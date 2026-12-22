// Button primitive : all geometry in CSS classes (globals.css .btn--*).
// Supports: primary / secondary / danger / outline-danger / ghost / link / link-danger variants,
// sm/md/lg sizes, loading spinner (label kept visible), optional KeyHint chip,
// and href prop, which renders a link with the same classes instead of a
// <button>: `next/link` when the href is a page of this app (so the press
// navigates without loading the document again) and a plain `<a>` for
// everything else (see `isInAppPageHref`, the one place the rule lives).
//
// Call sites that pass style={{}} for layout override still work; those are
// caller-owned dynamic values, not component geometry.

import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  CSSProperties,
  ReactNode,
} from "react";
import Link from "next/link";
import { KeyHint } from "./KeyHint";

type Variant =
  | "primary"
  | "secondary"
  | "danger"
  | "outline-danger"
  | "ghost"
  | "link"
  | "link-danger";

interface ButtonBaseProps {
  variant?: Variant;
  size?: "sm" | "md" | "lg";
  loading?: boolean;
  children: ReactNode;
  /** Renders a KeyHint chip after the label (inside the button). */
  keyHint?: string;
  /** When set, renders a link (next/link for a page of this app, a plain
   * `<a>` otherwise) instead of `<button>`; see `isInAppPageHref`. */
  href?: string;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
}

type ButtonProps = ButtonBaseProps &
  (
    | Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof ButtonBaseProps>
    | Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof ButtonBaseProps>
  );

const VARIANT_CLASS: Record<Variant, string> = {
  primary: "btn-primary",
  secondary: "btn-secondary",
  danger: "btn-danger",
  "outline-danger": "btn-outline-danger",
  ghost: "btn-ghost",
  link: "btn-link",
  "link-danger": "btn-link btn-link-danger",
};

const SIZE_CLASS: Record<string, string> = {
  sm: "btn--sm",
  md: "btn--md",
  lg: "btn--lg",
};

/**
 * The one place that decides whether `href` becomes a client navigation
 * (`next/link`) or stays a plain anchor. A press of a client navigation
 * swaps the route in place; the document is not loaded again.
 *
 * Only a page of this app qualifies: an absolute path that is not a backend
 * route. Every other href must keep the browser's own navigation:
 *
 * - `/api` and `/api/...`: the backend answers these (GitHub connect
 *   redirects onwards to github.com), so a client navigation would break it;
 * - `//host` and `/\host`: protocol-relative, i.e. another host;
 * - an absolute address (`https://idp.example/...`, single sign-on), any
 *   other scheme (`mailto:`, `tel:`) and a bare `#` or `#section` (an
 *   in-page jump, not a route) are not paths of this app: they do not start
 *   with a single `/`;
 * - `target` asks for a new browsing context and `download` for a file save:
 *   both need the browser's navigation, not ours. Either one counts as set
 *   even when empty, because that is what `<a download>` and `download={true}`
 *   render to.
 */
function isInAppPageHref(
  href: string,
  anchor: Pick<AnchorHTMLAttributes<HTMLAnchorElement>, "target" | "download">,
): boolean {
  if (anchor.target != null || anchor.download != null) return false;
  if (!href.startsWith("/")) return false;
  if (href.startsWith("//") || href.startsWith("/\\")) return false;
  const path = href.split(/[?#]/)[0] ?? "";
  return path !== "/api" && !path.startsWith("/api/");
}

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  children,
  disabled,
  className,
  keyHint,
  href,
  style,
  ...rest
}: ButtonProps) {
  const isLink = variant === "link" || variant === "link-danger";

  const classes = [
    VARIANT_CLASS[variant],
    !isLink ? `btn--box ${SIZE_CLASS[size]}` : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <>
      {loading && <span className="btn-spinner" aria-hidden="true" />}
      {children}
      {keyHint && <KeyHint>{keyHint}</KeyHint>}
      {loading && <span className="sr-only">Loading</span>}
    </>
  );

  if (href) {
    const anchor: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string } = {
      href,
      className: classes,
      style, // dynamic: caller-owned layout override, forwarded as-is
      ...(rest as AnchorHTMLAttributes<HTMLAnchorElement>),
    };
    // A page of this app is a client navigation; everything else keeps the
    // browser's own navigation (plain anchor).
    if (isInAppPageHref(href, anchor)) {
      return <Link {...anchor}>{content}</Link>;
    }
    return <a {...anchor}>{content}</a>;
  }

  return (
    <button
      disabled={disabled || loading}
      className={classes}
      // eslint-disable-next-line no-restricted-syntax
      style={style} /* dynamic: caller-owned layout override */
      aria-busy={loading || undefined}
      {...(rest as ButtonHTMLAttributes<HTMLButtonElement>)}
    >
      {content}
    </button>
  );
}
