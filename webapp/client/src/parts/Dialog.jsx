import { useEffect, useRef } from 'react';

/** A box over the page. The browser keeps the focus inside it, and Escape closes it. */
export function Dialog({ title, onClose, small, children }) {
  const box = useRef(null);
  useEffect(() => { box.current.showModal(); }, []);
  return (
    <dialog ref={box} className={small ? 'dialog small-dialog' : 'dialog'} aria-labelledby="dialog-title" onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <h2 id="dialog-title">{title}</h2>
      {children}
    </dialog>
  );
}
