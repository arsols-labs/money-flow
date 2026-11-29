let activeConfirmHandler = (message) =>
  typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(message)
    : false;

export function confirmAction(message) {
  return activeConfirmHandler(message);
}

export function setConfirmHandler(handler) {
  if (typeof handler !== 'function') {
    throw new TypeError('Confirm handler must be a function');
  }
  activeConfirmHandler = handler;
}

export function resetConfirmHandler() {
  activeConfirmHandler = (message) =>
    typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(message)
      : false;
}
