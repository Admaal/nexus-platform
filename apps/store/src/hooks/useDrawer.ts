import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getVisibleFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.closest("[hidden], [inert]")) return false;
    const closedDetails = el.closest("details:not([open])");
    if (closedDetails) {
      // Solo el <summary> directo de un <details> cerrado permanece enfocable.
      const summary = el.closest("summary");
      return summary !== null && summary.parentElement === closedDetails;
    }
    return true;
  });
}

/** Cierra el drawer con Escape mientras está abierto. */
export function useEscapeToClose(isOpen: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);
}

/** Gestiona el foco en un drawer modal: entra al abrir, atrapa Tab, bloquea fondo/scroll y restaura al cerrar. */
export function useDrawerFocus(
  isOpen: boolean,
  containerRef: RefObject<HTMLElement | null>,
  options?: { shouldRestoreFocus?: () => boolean },
): void {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const shouldRestoreFocusRef = useRef(options?.shouldRestoreFocus);

  useEffect(() => {
    shouldRestoreFocusRef.current = options?.shouldRestoreFocus;
  }, [options?.shouldRestoreFocus]);

  useEffect(() => {
    if (!isOpen) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const previous = previousFocusRef.current;
        previousFocusRef.current = null;
        const shouldRestore = shouldRestoreFocusRef.current ? shouldRestoreFocusRef.current() : true;
        if (shouldRestore && previous && previous.isConnected) previous.focus();
      }
      return undefined;
    }

    wasOpenRef.current = true;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const container = containerRef.current;
    const inerted: HTMLElement[] = [];
    const parent = container?.parentElement;
    if (parent && container) {
      for (const child of Array.from(parent.children)) {
        if (
          child instanceof HTMLElement &&
          child !== container &&
          !child.classList.contains("overlay") &&
          !child.hasAttribute("inert")
        ) {
          child.setAttribute("inert", "");
          inerted.push(child);
        }
      }
    }

    if (container) {
      const first = getVisibleFocusables(container)[0];
      (first ?? container).focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const el = containerRef.current;
      if (!el) return;
      const focusables = getVisibleFocusables(el);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !el.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !el.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = prevOverflow;
      for (const node of inerted) node.removeAttribute("inert");
    };
  }, [isOpen, containerRef]);
}
