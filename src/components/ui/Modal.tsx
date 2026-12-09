import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { IconButton } from "./Button";
import { cn } from "../../lib/cn";

/**
 * One frame for every tool card (download, compress, trim, convert, extract
 * audio) and the other dialogs built on this Modal.
 *
 * - Width: a landscape rectangle that grows with the window but stops well
 *   short of filling a large screen.
 * - Height: starts at a modest minimum and grows with its content up to a
 *   fixed maximum, which is always kept inside the window; past that only the
 *   body scrolls, the card itself never stretches further.
 *
 * Every limit is wrapped in `min(..., 100vh/100vw - margin)` so a small window
 * still gets a card that fits on screen.
 */
const MODAL_SIZE = {
  regular: cn(
    "w-[min(clamp(36rem,48vw,42rem),calc(100vw-2rem))]",
    "min-h-[min(18rem,calc(100vh-3.5rem))]",
    "max-h-[min(34rem,calc(100vh-3.5rem))]",
  ),
  wide: cn(
    "w-[min(clamp(42rem,62vw,54rem),calc(100vw-2rem))]",
    "min-h-[min(20rem,calc(100vh-3.5rem))]",
    "max-h-[min(38rem,calc(100vh-3.5rem))]",
  ),
} as const;

interface ModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keepOnOutsideClick?: boolean;
  wide?: boolean;
  title: string;
  description?: string;
  icon?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Modal({
  open,
  onOpenChange,
  keepOnOutsideClick,
  wide,
  title,
  description,
  icon,
  footer,
  children,
  className,
}: ModalProps) {
  const { t } = useTranslation();
  const { bodyRef, contentRef, moreBelow, measure } = useMoreBelow(open);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className={cn(
            "fixed inset-0 z-50 bg-scrim",
            "data-[state=open]:animate-[fade-in_var(--duration-fast)_var(--ease-out-quart)]",
          )}
        />

        <Dialog.Content
          tabIndex={-1}
          onPointerDownOutside={(event) => {
            if (keepOnOutsideClick) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest("[data-own-escape]")) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const content = event.currentTarget as HTMLElement | null;
            const first = content?.querySelector<HTMLElement>(
              '[data-autofocus], input:not([type="hidden"]), textarea, select',
            );
            (first ?? content)?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          aria-describedby={description ? undefined : ""}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 flex flex-col",
            wide ? MODAL_SIZE.wide : MODAL_SIZE.regular,
            "-translate-x-1/2 -translate-y-1/2",
            "overflow-hidden rounded-xl border border-line bg-surface shadow-(--shadow-panel)",
            "data-[state=open]:animate-[scale-in_var(--duration-base)_var(--ease-out-quart)]",
            "focus:outline-none",
            className,
          )}
        >
          <header className="flex shrink-0 items-center gap-2.5 border-b border-line px-5 py-3.5">
            {icon}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <Dialog.Title className="truncate text-base font-semibold text-fg">
                {title}
              </Dialog.Title>
              {description && (
                <Dialog.Description className="truncate text-xs text-fg-muted">
                  {description}
                </Dialog.Description>
              )}
            </div>
            <Dialog.Close asChild>
              <IconButton label={t("close")}>
                <X size={16} />
              </IconButton>
            </Dialog.Close>
          </header>

          {/* The body is the only part that scrolls; header and action stay put. */}
          <div
            ref={bodyRef}
            onScroll={measure}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          >
            <div
              ref={contentRef}
              className={cn("flex flex-col gap-4 px-5 pt-4", footer ? "pb-6" : "pb-5")}
            >
              {children}
            </div>
          </div>

          {/* The action belongs to the card, not to a separate bar: same surface,
              no divider at rest. A hairline and a soft shadow appear only while
              content is hidden beneath it, so the user knows there is more. */}
          {footer && (
            <div
              className={cn(
                "relative shrink-0 px-5 pb-5 pt-1",
                "transition-shadow duration-(--duration-fast)",
                moreBelow && "border-t border-line pt-4 shadow-[0_-10px_16px_-14px_rgb(0_0_0/0.45)]",
              )}
            >
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Whether the scrolling body has content hidden below its fold. Re-measured on
 * scroll and whenever the body or its content changes size (an option opening,
 * a preview loading), so the action's divider is only drawn when it means
 * something.
 */
function useMoreBelow(open: boolean) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [moreBelow, setMoreBelow] = useState(false);

  const measure = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    setMoreBelow(body.scrollHeight - body.scrollTop - body.clientHeight > 1);
  }, []);

  useEffect(() => {
    if (!open) return;
    // The portal mounts after this effect's first pass; wait a frame for it.
    let observer: ResizeObserver | undefined;
    const frame = requestAnimationFrame(() => {
      const body = bodyRef.current;
      const content = contentRef.current;
      if (!body || !content) return;
      observer = new ResizeObserver(measure);
      observer.observe(body);
      observer.observe(content);
      measure();
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [open, measure]);

  return { bodyRef, contentRef, moreBelow, measure };
}
