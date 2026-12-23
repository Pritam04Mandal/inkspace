/* toast.js — transient status messages. */
const host = () => document.getElementById('toasts');

export function toast(message, ms = 2200) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  host().append(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, ms);
  return el;
}
