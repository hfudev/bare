import { type RefObject, useEffect, useRef, useState } from "react";

/** Subscribes to the OS `(prefers-color-scheme: dark)` media query. */
export function useDarkScheme(): boolean {
  const [isDark, setIsDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (event: MediaQueryListEvent) => setIsDark(event.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  return isDark;
}

/** Dismisses a floating menu on outside pointerdown, Escape, blur, and optionally scroll. */
export function useDismissMenu(
  open: boolean,
  menuRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  closeOnScroll = false,
): void {
  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    if (closeOnScroll) {
      window.addEventListener("scroll", onClose, true);
    }
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      if (closeOnScroll) {
        window.removeEventListener("scroll", onClose, true);
      }
      window.removeEventListener("blur", onClose);
    };
  }, [closeOnScroll, menuRef, onClose, open]);
}

/** Syncs a native `<dialog>` modal with `open`, including WebKit light-dismiss and focus restore. */
export function useDialogModal(
  dialogRef: RefObject<HTMLDialogElement | null>,
  open: boolean,
  onBeforeShow?: () => void,
): void {
  const wasOpenRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      wasOpenRef.current = true;
      onBeforeShow?.();
      if (!dialog.open) {
        dialog.showModal();
      }
      return;
    }
    if (dialog.open) {
      dialog.close();
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active?.closest?.(".cm-editor, .terminal-viewport")) {
          return;
        }
        if (target?.isConnected) {
          target.focus({ preventScroll: true });
        }
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogRef, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) {
      return;
    }
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, [dialogRef]);
}

/** Writes plain text to the clipboard, falling back to `execCommand("copy")` when needed. */
export function copyToClipboard(text: string): void {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {
      document.execCommand("copy");
    });
  } else {
    document.execCommand("copy");
  }
}
