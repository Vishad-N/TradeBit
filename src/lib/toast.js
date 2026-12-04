// Small success / error pop-up. Lives on <body>, so it survives a modal closing or a table reloading.
import '../styles/toast.css';

let box;
function show(type, message) {
  if (!box?.isConnected) {
    box = document.createElement('div');
    box.className = 'tb-toasts';
    box.setAttribute('aria-live', 'polite');
    document.body.appendChild(box);
  }
  const el = document.createElement('button'); // click to dismiss
  el.type = 'button';
  el.className = `tb-toast tb-toast-${type}`;
  el.textContent = message;
  el.onclick = () => el.remove();
  box.appendChild(el);
  setTimeout(() => el.remove(), type === 'error' ? 8000 : 4000);
}

export const toast = {
  success: (message) => show('ok', message),
  /** `action` says what failed; the error's own message says why. */
  error: (action, err) => show('error', `${action} ${err?.message || 'Please try again.'}`),
};
