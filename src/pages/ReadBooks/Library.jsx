import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { API_URL } from '../../services/api.js';
import { readingApi } from '../../services/readingApi.js';

// Cover palettes, in the site's colours. Chosen by position so a book keeps its colour while the list is stable.
const COVERS = [
  { bg: '#24472F', fg: '#F3F4EF', accent: '#B8D83D' },
  { bg: '#34297F', fg: '#F3F4EF', accent: '#B8D83D' },
  { bg: '#151814', fg: '#F3F4EF', accent: '#B8D83D' },
  { bg: '#B8D83D', fg: '#151814', accent: '#151814' },
];

const monogram = title => title.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();

const STATE_LABEL = {
  UNLOCKED: null,
  LOCKED: 'Task to unlock',
  PENDING_REVIEW: 'Waiting for approval',
  REJECTED: 'Needs another try',
  REVOKED: 'Access removed',
  EXPIRED: 'Access expired',
  NO_TASK: 'Coming soon',
  CLUB_ONLY: '1% Club only',
  GUEST: 'Log in to read', // logged-out visitor browsing the public catalog
};

export function LockIcon({ open }) {
  return (
    <svg className={`lib-lock${open ? ' is-open' : ''}`} viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4.5" y="10.5" width="15" height="10" rx="2.5" />
      <path className="lib-shackle" d={open ? 'M8 10.5V7a4 4 0 0 1 7.6-1.7' : 'M8 10.5V7.5a4 4 0 0 1 8 0v3'} />
      <circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

// One book in the library. Unlocked books open the reader; the rest open the task that unlocks them.
export function BookCard({ book, index, fresh, onOpen }) {
  const cover = COVERS[index % COVERS.length];
  const open = book.state === 'UNLOCKED';
  const label = STATE_LABEL[book.state];
  const pct = book.progressPercentage || 0;
  const bundle = book.task?.unlocks?.length > 1 ? book.task.unlocks.length : 0;
  const tag = open && book.free ? 'Free now' : open && book.clubOnly ? (book.adminPreview ? '1% Club · admin preview' : '1% Club') : null;

  return (
    <li className={`lib-item${fresh ? ' is-fresh' : ''}`} style={{ '--i': index }}>
      <button type="button" className={`lib-card lib-${book.state.toLowerCase()}`} onClick={() => onOpen(book)} aria-label={`${book.title}. ${open ? (pct > 0 ? `Continue reading, ${pct}% done` : 'Open book') : label}`}>
        <span className="lib-cover" style={{ '--bg': cover.bg, '--fg': cover.fg, '--ac': cover.accent }} aria-hidden="true">
          {book.cover ? <img className="lib-img" src={`${API_URL}${book.cover}`} alt="" loading="lazy" /> : <><i className="lib-ring" /><span className="lib-mono">{monogram(book.title)}</span></>}
          <span className="lib-spine" />
          <span className={`lib-badge${open ? ' on' : ''}`}><LockIcon open={open} /></span>
          {tag && <span className={`lib-tag${book.free ? ' is-free' : ' is-club'}`}>{tag}</span>}
          {open && pct > 0 && <span className="lib-prog"><b style={{ width: `${pct}%` }} /></span>}
        </span>
        <span className="lib-info">
          <strong className="lib-title">{book.title}</strong>
          {book.description && <span className="lib-desc">{book.description}</span>}
          <span className="lib-foot">
            {open
              ? <span className="lib-cta">{pct > 0 ? `Continue · ${pct}%` : 'Read now'} <span className="ar">→</span></span>
              : <span className={`lib-chip lib-chip-${book.state.toLowerCase()}`}>{label}</span>}
            {!open && bundle > 0 && <span className="lib-bundle">+{bundle - 1} more with this task</span>}
            {!open && book.freeLabel && <span className="lib-bundle lib-freeon">Free on {book.freeLabel}</span>}
          </span>
        </span>
      </button>
    </li>
  );
}

// Slide-in panel for a locked book: the task that opens it, the other books it opens too, and its status.
export function TaskPanel({ book, busy, error, onClose, onSubmit }) {
  const closeRef = useRef(null);
  const task = book.task;

  useEffect(() => {
    const opener = document.activeElement;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const t = setTimeout(() => closeRef.current?.focus(), 80);
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
      opener?.focus?.();
    };
  }, [onClose]);

  const others = (task?.unlocks || []).filter(b => b.id !== book.id);
  const state = book.state;

  return (
    <div className="lib-back" role="dialog" aria-modal="true" aria-labelledby="lib-p-t" onClick={e => e.target === e.currentTarget && onClose()}>
      <aside className="lib-panel">
        <button ref={closeRef} type="button" className="lib-x" aria-label="Close" onClick={onClose}>✕</button>

        <span className="label lib-p-1">{state === 'PENDING_REVIEW' ? 'Submitted' : state === 'CLUB_ONLY' ? '1% Club' : 'Unlock this book'}</span>
        <h2 id="lib-p-t" className="lib-p-title lib-p-2">{book.title}</h2>

        {state === 'CLUB_ONLY' && (
          <div className="lib-p-3">
            <p className="lib-note">This book is part of the 1% Club. It opens automatically for 1% Club members, and tasks or free days do not unlock it.</p>
            <Link className="btn btn-lime lib-submit" to="/1-percent-club" onClick={onClose}>See the 1% Club <span className="ar">→</span></Link>
          </div>
        )}
        {state === 'NO_TASK' && <p className="lib-note lib-p-3">There is no task for this book yet. Please check back soon.</p>}
        {state === 'EXPIRED' && <p className="lib-note lib-p-3">Your reading access has expired. {book.canRenew ? 'Ask to renew it and an admin will review your request.' : 'Please contact the team to renew it.'}</p>}
        {state === 'REVOKED' && <p className="lib-note lib-p-3">Your reading access to this book was removed. Please contact the team if you think this is a mistake.</p>}

        {book.freeLabel && state !== 'CLUB_ONLY' && (
          <p className="lib-note lib-p-3">This book is also free to read on <b>{book.freeLabel}</b>, no task needed.</p>
        )}

        {task && (state === 'LOCKED' || state === 'REJECTED' || state === 'PENDING_REVIEW' || book.canRenew) && (
          <>
            {state === 'REJECTED' && (
              <div className="rd-notice lib-p-3" role="status">
                <strong>Task requires revision</strong>
                <p>Your previous submission was not approved.</p>
                {book.rejectionReason ? <p><b>Reason:</b> {book.rejectionReason}</p> : null}
              </div>
            )}
            <div className="lib-task lib-p-3">
              <span className="lib-task-k">Your task</span>
              <h3>{task.title}</h3>
              <p className="rd-pre">{task.description}</p>
            </div>

            {others.length > 0 && (
              <div className="lib-also lib-p-4">
                <span className="lib-task-k">Completing it also unlocks</span>
                <ul>{others.map((b, i) => <li key={b.id} style={{ '--j': i }}><LockIcon />{b.title}</li>)}</ul>
              </div>
            )}

            {error && <p className="rd-error" role="alert">{error.message}</p>}

            {state === 'PENDING_REVIEW' ? (
              <div className="lib-wait lib-p-5" role="status">
                <span className="lib-pulse" aria-hidden="true" />
                <div>
                  <strong>Waiting for approval</strong>
                  <p>Your task was submitted. {others.length > 0 ? 'These books unlock' : 'This book unlocks'} as soon as an admin approves it. You can close this and come back.</p>
                </div>
              </div>
            ) : (
              <button type="button" className="btn btn-lime lib-submit lib-p-5" onClick={onSubmit} disabled={busy}>
                {busy ? 'Submitting…' : state === 'REJECTED' ? 'Submit again' : book.canRenew ? 'Request renewal' : 'Mark as Completed'} <span className="ar">→</span>
              </button>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

// Search box plus the books to show for it: all of them while empty, otherwise the server's matches in ranked order.
export function useBookSearch(books) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState(null); // { q, ids } or { q, failed }
  const q = query.trim();

  useEffect(() => {
    if (!q) return undefined;
    let live = true;
    const t = setTimeout(() => {
      readingApi.search(q).then(r => live && setResult({ q, ids: r.ids }), () => live && setResult({ q, failed: true }));
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);

  // While the next answer is on its way the previous one stays on screen.
  const ids = q ? result?.ids : null;
  const byId = new Map((books || []).map(b => [b.id, b]));
  const shown = ids ? ids.map(id => byId.get(id)).filter(Boolean) : books || [];
  const note = !q ? '' : result?.q !== q ? 'Searching…' : result.failed ? 'Search is unavailable right now.' : shown.length === 0 ? `No books match “${q}”.` : `${shown.length} found`;

  const box = (
    <div className="lib-search" role="search">
      <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search books" aria-label="Search books" maxLength={100} />
      <span role="status">{note}</span>
    </div>
  );
  return { box, shown };
}

export function LibrarySkeleton() {
  return (
    <ul className="lib-grid" aria-hidden="true">
      {[0, 1, 2, 3].map(i => (
        <li key={i} className="lib-item" style={{ '--i': i }}>
          <div className="lib-card lib-skel"><span className="lib-cover" /><span className="lib-info"><i /><i /></span></div>
        </li>
      ))}
    </ul>
  );
}
