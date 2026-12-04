import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  OnModuleInit,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { AuthGuard, AuthUser, CurrentUser, Roles } from '../auth/auth.guard';
import { assertTyped, auditDelete } from '../audit/audit';
import { PdfProcessor } from './pdf-processor';
import { fetchPdfFromLink } from './link-fetch';
import { forgetAccess } from '../reading/access-memo';

type UploadedPdf = { buffer: Buffer; size: number };
const MAX_PDF_BYTES = (Number(process.env.MAX_PDF_MB) || 50) * 1024 * 1024;
// Books added from a link are downloaded by the server, so they can be larger than a browser upload.
const MAX_LINK_PDF_BYTES = (Number(process.env.MAX_LINK_PDF_MB) || 300) * 1024 * 1024;
const LINK_PREFIX = 'link:';
const MAX_COVER_BYTES = 2 * 1024 * 1024;
const COVER_MIME: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function sniffCover(buf: Buffer): { ext: 'jpg' | 'png' | 'webp'; mime: string } | null {
  if (buf.length > 12 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length > 12 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mime: 'image/png' };
  if (buf.length > 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

/** Network failures often carry no message of their own (AggregateError), only codes. */
function describeError(e: any): string {
  if (e?.message) return e.cause?.code ? `${e.message} (${e.cause.code})` : e.message;
  const code = e?.code || e?.errors?.[0]?.code || e?.cause?.code;
  return code ? `Network error (${code}). Press Retry.` : 'Processing failed';
}

export class CreateBookDto {
  @IsString() @MinLength(1) @MaxLength(200) title: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  /** Only 1% Club members (and admins, for testing) can read it. Arrives as the string "true" from the multipart upload form. */
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() clubOnly?: boolean;
}

export class CreateBookFromLinkDto extends CreateBookDto {
  @IsString() @MinLength(8) @MaxLength(1000) url: string;
}

export class UpdateBookDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @Type(() => Boolean) @IsBoolean() isActive?: boolean;
  @IsOptional() @Type(() => Boolean) @IsBoolean() clubOnly?: boolean;
}

/** Admin-facing view: never includes originalFilePath. */
const bookSelect = {
  id: true,
  title: true,
  description: true,
  pageCount: true,
  status: true,
  processingError: true,
  isActive: true,
  clubOnly: true,
  coverKey: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const pageKey = (bookId: string, page: number) => `books/${bookId}/pages/${page}.jpg`;

@Injectable()
export class BooksService implements OnModuleInit {
  private readonly log = new Logger('Books');
  /** Books are converted one at a time: converting several together runs a small server out of memory. */
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly prisma: PrismaService, private readonly storage: StorageService, private readonly pdf: PdfProcessor) {}

  /** Processing runs in memory, so a restart kills it. Mark those books FAILED so the admin can press Retry. */
  async onModuleInit() {
    const { count } = await this.prisma.book.updateMany({
      where: { status: 'PROCESSING' },
      data: { status: 'FAILED', processingError: 'Processing was interrupted by a server restart. Press Retry.' },
    });
    if (count) this.log.warn(`${count} book(s) were left in PROCESSING by a restart and are now FAILED (retry them from the admin).`);
  }

  list() {
    return this.prisma.book.findMany({ where: { archivedAt: null }, select: bookSelect, orderBy: { createdAt: 'desc' } });
  }

  async create(dto: CreateBookDto, file?: UploadedPdf) {
    if (!file) throw new BadRequestException('A PDF file is required');
    // Do not trust the extension or declared mime type: check the PDF signature.
    if (file.size > MAX_PDF_BYTES) throw new BadRequestException(`PDF is larger than ${MAX_PDF_BYTES / 1024 / 1024}MB`);
    if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new BadRequestException('File is not a valid PDF');

    const book = await this.prisma.book.create({
      data: { title: dto.title.trim(), description: dto.description?.trim() ?? '', clubOnly: dto.clubOnly === true, originalFilePath: 'pending', status: 'PROCESSING' },
    });
    const originalKey = `books/${book.id}/original.pdf`;
    try {
      await this.storage.put(originalKey, file.buffer, 'application/pdf');
    } catch (e: any) {
      // Do not leave a half-created book (stuck in PROCESSING) behind when storage rejects the upload.
      this.log.error(`Storing original for book ${book.id} failed: ${e?.message}`);
      await this.prisma.book.delete({ where: { id: book.id } }).catch(() => undefined);
      throw new BadGatewayException(`File storage rejected the upload: ${e?.message ?? 'unknown error'}`);
    }
    await this.prisma.book.update({ where: { id: book.id }, data: { originalFilePath: originalKey } });

    // Process in the background so the upload request returns immediately.
    this.enqueue(book.id, originalKey); // read back from storage, so waiting uploads hold no memory
    return this.prisma.book.findUniqueOrThrow({ where: { id: book.id }, select: bookSelect });
  }

  /**
   * Adds a book from a link (Google Drive "anyone with the link", Dropbox, or any direct https link). The server
   * downloads the PDF in the background and converts it exactly like an uploaded one. The original is not stored
   * (small storage plans reject large files); only the link is kept so "Retry" can download it again.
   */
  async createFromLink(dto: CreateBookFromLinkDto) {
    const url = dto.url.trim();
    const book = await this.prisma.book.create({
      data: { title: dto.title.trim(), description: dto.description?.trim() ?? '', clubOnly: dto.clubOnly === true, originalFilePath: `${LINK_PREFIX}${url}`, status: 'PROCESSING' },
    });
    this.enqueue(book.id, book.originalFilePath);
    return this.prisma.book.findUniqueOrThrow({ where: { id: book.id }, select: bookSelect });
  }

  async reprocess(id: string) {
    const book = await this.prisma.book.findUnique({ where: { id } });
    if (!book) throw new NotFoundException('Book not found');
    if (book.status === 'PROCESSING') throw new BadRequestException('Book is already being processed');
    await this.prisma.book.update({ where: { id }, data: { status: 'PROCESSING', processingError: null } });
    this.enqueue(id, book.originalFilePath);
    return this.prisma.book.findUniqueOrThrow({ where: { id }, select: bookSelect });
  }

  private enqueue(bookId: string, source: string) {
    this.queue = this.queue.then(() => this.process(bookId, source));
  }

  /** `source` is the book's originalFilePath: a "link:" URL or the storage key of an uploaded PDF. */
  private async process(bookId: string, source: string) {
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'book-'));
      const file = join(dir, 'book.pdf');
      if (source.startsWith(LINK_PREFIX)) await fetchPdfFromLink(source.slice(LINK_PREFIX.length), MAX_LINK_PDF_BYTES, file);
      else await writeFile(file, await this.storage.get(source));
      const pageCount = await this.pdf.renderPages(file, (n, jpeg) => this.storage.put(pageKey(bookId, n), jpeg, 'image/jpeg'));
      await this.prisma.book.update({ where: { id: bookId }, data: { pageCount, status: 'READY', processingError: null } });
      this.log.log(`Book ${bookId} ready (${pageCount} pages)`);
    } catch (e: any) {
      const reason = describeError(e);
      this.log.error(`Book ${bookId} processing failed: ${reason}`);
      await this.prisma.book
        .update({ where: { id: bookId }, data: { status: 'FAILED', processingError: reason.slice(0, 500) } })
        .catch(() => undefined);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async update(id: string, dto: UpdateBookDto) {
    try {
      const updated = await this.prisma.book.update({ where: { id }, data: dto, select: bookSelect });
      forgetAccess(); // hiding a book or making it club-only changes who may read it
      return updated;
    } catch (e) {
      // Only "no such record" is a 404; anything else (database down, bad data) must surface as the real error.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') throw new NotFoundException('Book not found');
      throw e;
    }
  }

  /** Public: the cover image of an active book. */
  async cover(id: string) {
    const b = await this.prisma.book.findUnique({ where: { id } });
    if (!b || !b.isActive || !b.coverKey) throw new NotFoundException();
    const ext = b.coverKey.split('.').pop() || 'jpg';
    return { body: await this.storage.get(b.coverKey), mime: COVER_MIME[ext] || 'application/octet-stream' };
  }

  async setCover(id: string, file?: { buffer: Buffer; size: number }) {
    if (!file) throw new BadRequestException('Choose an image to upload.');
    const b = await this.prisma.book.findUnique({ where: { id } });
    if (!b) throw new NotFoundException('Book not found');
    if (file.size > MAX_COVER_BYTES) throw new BadRequestException('Cover must be 2MB or smaller.');
    const img = sniffCover(file.buffer);
    if (!img) throw new BadRequestException('Cover must be a JPG, PNG or WEBP image.');
    const key = `books/${id}/cover-${Date.now()}.${img.ext}`;
    await this.storage.put(key, file.buffer, img.mime);
    const updated = await this.prisma.book.update({ where: { id }, data: { coverKey: key }, select: bookSelect });
    if (b.coverKey) await this.storage.deleteKey(b.coverKey).catch(() => undefined);
    return updated;
  }

  async clearCover(id: string) {
    const b = await this.prisma.book.findUnique({ where: { id } });
    if (!b) throw new NotFoundException('Book not found');
    if (b.coverKey) {
      await this.prisma.book.update({ where: { id }, data: { coverKey: null } });
      await this.storage.deleteKey(b.coverKey).catch(() => undefined);
    }
    return { cleared: true };
  }

  /**
   * "Delete" = archive. The book is hidden from the library and the admin list, but nothing is erased: its stored pages, every
   * reader's access grant and reading progress stay (the foreign keys are RESTRICT, so a hard delete is refused anyway).
   */
  async remove(id: string, confirm: string | undefined, actor: AuthUser) {
    const book = await this.prisma.book.findUnique({ where: { id } });
    if (!book || book.archivedAt) throw new NotFoundException('Book not found');
    const [access, progress] = await Promise.all([this.prisma.readingAccess.count({ where: { bookId: id } }), this.prisma.readingProgress.count({ where: { bookId: id } })]);
    assertTyped(confirm, book.title, `the book "${book.title}" (${access} reader(s) have access to it)`);
    await auditDelete(this.prisma, actor, 'Book', id, book.title, { book, accessGrants: access, progressRows: progress }, 'ARCHIVE');
    await this.prisma.book.update({ where: { id }, data: { archivedAt: new Date(), isActive: false } });
    forgetAccess();
    return { deleted: true, archived: true };
  }
}

@Controller('admin/books')
@UseGuards(AuthGuard)
@Roles('ADMIN')
class AdminBooksController {
  constructor(private readonly books: BooksService) {}

  @Get()
  list() {
    return this.books.list();
  }

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_PDF_BYTES, files: 1 } }))
  create(@Body() dto: CreateBookDto, @UploadedFile() file?: UploadedPdf) {
    return this.books.create(dto, file);
  }

  @Post('from-link')
  createFromLink(@Body() dto: CreateBookFromLinkDto) {
    return this.books.createFromLink(dto);
  }

  @Post(':bookId/reprocess')
  reprocess(@Param('bookId') id: string) {
    return this.books.reprocess(id);
  }

  @Patch(':bookId')
  update(@Param('bookId') id: string, @Body() dto: UpdateBookDto) {
    return this.books.update(id, dto);
  }

  @Post(':bookId/cover')
  @UseInterceptors(FileInterceptor('cover', { limits: { fileSize: MAX_COVER_BYTES, files: 1 } }))
  setCover(@Param('bookId') id: string, @UploadedFile() cover?: { buffer: Buffer; size: number }) {
    return this.books.setCover(id, cover);
  }

  @Delete(':bookId/cover')
  clearCover(@Param('bookId') id: string) {
    return this.books.clearCover(id);
  }

  @Delete(':bookId')
  remove(@Param('bookId') id: string, @Query('confirm') confirm: string | undefined, @CurrentUser() admin: AuthUser) {
    return this.books.remove(id, confirm, admin);
  }
}

@Controller('books')
class PublicBooksController {
  constructor(private readonly books: BooksService) {}

  @Get(':bookId/cover')
  async cover(@Param('bookId') id: string, @Res({ passthrough: true }) res: Response) {
    const { body, mime } = await this.books.cover(id);
    res.set({ 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    return new StreamableFile(body);
  }
}

@Module({
  controllers: [AdminBooksController, PublicBooksController],
  providers: [BooksService, PdfProcessor],
  exports: [BooksService],
})
export class BooksModule {}
