import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';

export function ConfirmationDialog({ title, description, children, action, cancelLabel = 'Cancel', actionClass = 'danger', onCancel, onConfirm }: {
  title: ReactNode;
  description: string;
  children?: ReactNode;
  action: string;
  cancelLabel?: string;
  actionClass?: 'danger' | 'primary';
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    cancelButton.current?.focus();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} className="remove-dialog" aria-labelledby={titleId}
      aria-describedby={descriptionId} onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}>
      <h2 id={titleId}>{title}</h2>
      <p id={descriptionId}>{description}</p>
      {children}
      <div className="actions">
        <button ref={cancelButton} className="secondary" onClick={onCancel}>{cancelLabel}</button>
        <button className={actionClass} onClick={onConfirm}>{action}</button>
      </div>
    </dialog>
  );
}
