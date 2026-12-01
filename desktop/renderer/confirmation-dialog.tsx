import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function ConfirmationDialog({ title, description, action, onCancel, onConfirm }: {
  title: ReactNode;
  description: string;
  action: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    cancelButton.current?.focus();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} className="remove-dialog" aria-labelledby="confirmation-title"
      aria-describedby="confirmation-description" onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}>
      <h2 id="confirmation-title">{title}</h2>
      <p id="confirmation-description">{description}</p>
      <div className="actions">
        <button ref={cancelButton} className="secondary" onClick={onCancel}>Cancel</button>
        <button className="danger" onClick={onConfirm}>{action}</button>
      </div>
    </dialog>
  );
}
