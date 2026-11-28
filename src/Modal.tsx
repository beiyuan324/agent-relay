import { useId, useRef, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";
import { useFocusScope } from "./ui";

export function Modal({ title, subtitle, close, children, footer, initialFocus, wide = false }: {
  title: string; subtitle?: string; close: () => void; children: ReactNode;
  footer?: ReactNode; initialFocus?: RefObject<HTMLElement | null>; wide?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId(), subtitleId = useId();
  useFocusScope(panel, true, close, initialFocus);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={subtitle ? subtitleId : undefined} ref={panel} tabIndex={-1}>
      <header className="modal-header"><h2 id={titleId}>{title}</h2>{subtitle && <p className="modal-subtitle" id={subtitleId}>{subtitle}</p>}<button className="icon-button modal-close" aria-label="关闭" onClick={close}><X size={17} /></button></header>
      <div className="modal-body">{children}</div>
      {footer && <footer className="modal-footer">{footer}</footer>}
    </div>
  </div>;
}
