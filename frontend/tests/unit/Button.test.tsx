/** @vitest-environment jsdom */
/**
 * `Button`'s `href`: which links navigate on the client and which keep the
 * browser's own navigation.
 *
 * A press of a link to a page of this app swaps the route in place, so the
 * document is not loaded again. Every other href must keep the browser's
 * navigation, because a client navigation there would be wrong: `/api/...` is
 * the backend (GitHub connect redirects onwards to github.com), an absolute
 * address is another site (single sign-on), `//host` is another host, a bare
 * `#` is an in-page jump, `mailto:` is another scheme, and `target` /
 * `download` ask the browser for a new context or a file save.
 *
 * The client-navigation side is `next/link`, so these tests render the real
 * `next/link` and hand it a stand-in router through Next's own `RouterContext`
 * (the router is the environment the link navigates through, not the rule
 * under test). That makes the two outcomes observable as what the pressed
 * element does with the click:
 *   - a client navigation: the click is default-prevented (no document load)
 *     and the router is told to go to that exact address;
 *   - the browser's own navigation: the click is left alive and the router
 *     hears nothing.
 * The same holds for a modified click (ctrl, cmd, shift) on an in-app link:
 * left alive, so the browser still opens it elsewhere.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime";
import { Button } from "../../src/components/ui/Button";

/** The page the link is pressed on. */
const CURRENT = "/settings";
const IN_APP = "/settings/team?teamId=t9#api-tokens";

let pushed: string[];

beforeEach(() => {
  pushed = [];
});

function fakeRouter() {
  return {
    pathname: CURRENT,
    asPath: CURRENT,
    query: {},
    basePath: "",
    isReady: true,
    push: (url: string) => pushed.push(url),
    replace: (url: string) => pushed.push(url),
    prefetch: () => {},
  };
}

function renderButton(children: ReactNode): RenderResult {
  return render(
    <RouterContext.Provider value={fakeRouter() as never}>{children}</RouterContext.Provider>,
  );
}

/**
 * Clicks `link` and reports whether the click was default-prevented by the
 * time it had passed the element's own handlers (that is what decides whether
 * the browser loads the document). The preventDefault it adds for a live click
 * only keeps jsdom from attempting a navigation it cannot perform.
 */
function clickAndReadCanceled(link: HTMLElement, init?: MouseEventInit): boolean {
  let canceled = false;
  const settle = (event: Event) => {
    canceled = event.defaultPrevented;
    if (!canceled) event.preventDefault();
  };
  document.addEventListener("click", settle);
  try {
    fireEvent.click(link, init);
  } finally {
    document.removeEventListener("click", settle);
  }
  return canceled;
}

function linkOf(rendered: RenderResult): HTMLElement {
  const link = screen.getByRole("link", { name: /Open/ });
  expect(rendered.container.contains(link)).toBe(true);
  return link;
}

type Case = {
  href: string;
  props?: Record<string, unknown>;
  /** true: a client navigation (next/link); false: the browser's own navigation. */
  client: boolean;
};

/**
 * One row per href and per prop that takes a link out of client navigation.
 * `props` rows repeat an in-app href so they state which input wins: `target`
 * or `download` beats an in-app path.
 */
const CASES: Case[] = [
  // Pages of this app, query and hash kept exactly as they are.
  { href: "/settings/team", client: true },
  { href: "/projects/p1/board", client: true },
  { href: "/tasks?teamId=t1&status=backlog", client: true },
  { href: IN_APP, client: true },
  { href: "/onboarding", client: true },
  // The backend's own root and routes: a client navigation would break the
  // GitHub connect redirect. `/apifilters` is not a backend route: the
  // boundary is the `/api` path segment, not the four leading characters.
  { href: "/api", client: false },
  { href: "/api/auth/github/connect", client: false },
  // The query and the hash are not part of the path.
  { href: "/api?x=1", client: false },
  { href: "/apifilters", client: true },
  // Other hosts and other schemes.
  { href: "https://idp.example.com/sso/start?team=t9", client: false },
  { href: "//other.example/settings", client: false },
  { href: "/\\other.example/settings", client: false },
  { href: "mailto:ops@example.com", client: false },
  { href: "tel:+15550100", client: false },
  // In-page jumps: not a route, and a client navigation would leave the page
  // under a new URL (the dev gallery's `#`).
  { href: "#", client: false },
  { href: "#api-tokens", client: false },
  // New browsing context or file save, on an in-app href: the browser wins.
  { href: "/settings/team", props: { target: "_blank" }, client: false },
  { href: "/settings/team", props: { target: "_self" }, client: false },
  { href: "/settings/team", props: { download: true }, client: false },
  // `download` as an empty string (what `<a download>` and `download={true}`
  // render to) is still a download, and so is the empty `target`.
  { href: "/settings/team", props: { download: "" }, client: false },
  { href: "/settings/team", props: { target: "" }, client: false },
  // Absent props do not take an in-app href out of client navigation.
  { href: "/settings/team", props: { target: undefined, download: undefined }, client: true },
];

describe("Button href: client navigation or the browser's own navigation", () => {
  it.each(CASES.map((c) => ({ ...c, props: c.props ?? {} })))(
    "$href $props: $client",
    ({ href, props, client }: Case & { props: Record<string, unknown> }) => {
      const rendered = renderButton(
        <Button variant="secondary" href={href} {...props}>
          Open team settings
        </Button>,
      );
      const link = linkOf(rendered);

      // The address a press goes to is the one the caller passed, query and
      // hash included, in both branches.
      expect(link).toHaveAttribute("href", href);

      expect(clickAndReadCanceled(link)).toBe(client);
      if (client) {
        expect(pushed).toEqual([href]);
      } else {
        expect(pushed).toEqual([]);
      }
    },
  );

  it.each([
    { label: "ctrl", init: { ctrlKey: true } },
    { label: "cmd", init: { metaKey: true } },
    { label: "shift", init: { shiftKey: true } },
  ])("a $label click on an in-app link is left to the browser", ({ init }) => {
    const rendered = renderButton(
      <Button variant="secondary" href={IN_APP}>
        Open team settings
      </Button>,
    );
    expect(clickAndReadCanceled(linkOf(rendered), init)).toBe(false);
    expect(pushed).toEqual([]);
  });

  it("runs the caller's onClick and still navigates on the client", () => {
    let clicks = 0;
    const rendered = renderButton(
      <Button variant="secondary" href={IN_APP} onClick={() => clicks++}>
        Open team settings
      </Button>,
    );
    clickAndReadCanceled(linkOf(rendered));
    expect(clicks).toBe(1);
    expect(pushed).toEqual([IN_APP]);
  });

  it("runs the caller's onClick on a plain anchor too", () => {
    let clicks = 0;
    const rendered = renderButton(
      <Button href="/api/auth/github/connect" onClick={() => clicks++}>
        Open team settings
      </Button>,
    );
    const link = linkOf(rendered);
    expect(clickAndReadCanceled(link)).toBe(false);
    expect(clicks).toBe(1);
    expect(pushed).toEqual([]);
  });

  /**
   * Both branches receive everything the caller put on the Button (class
   * names, aria-*, data-*, the ref) and put it on the rendered link.
   * `ref` is not in Button's props type, so no typed caller passes one, but
   * the rest spread forwards it and both branches must keep doing so.
   */
  function rendersCallerPropsOnTheLink(href: string): void {
    let refTarget: HTMLElement | null = null;
    const refProp: Record<string, unknown> = {
      ref: (el: HTMLElement | null) => {
        refTarget = el;
      },
    };
    renderButton(
      <Button
        href={href}
        {...refProp}
        className="my-extra-class"
        aria-label="Open team settings"
        aria-describedby="some-hint"
        data-testid="the-link"
      >
        Open team settings
      </Button>,
    );
    const link = screen.getByTestId<HTMLElement>("the-link");
    expect(link).toHaveClass("btn--box", "btn--md", "my-extra-class");
    expect(link).toHaveAttribute("aria-label", "Open team settings");
    expect(link).toHaveAttribute("aria-describedby", "some-hint");
    expect(refTarget).toBe(link);
  }

  it("keeps class names, aria-* and the ref on the client-navigation link", () => {
    rendersCallerPropsOnTheLink(IN_APP);
  });

  it("keeps class names, aria-* and the ref on the plain anchor", () => {
    rendersCallerPropsOnTheLink("/api/auth/github/connect");
  });

  it.each([
    { label: "disabled", props: { disabled: true }, spinner: false },
    { label: "loading", props: { loading: true }, spinner: true },
    {
      label: "disabled and loading",
      props: { disabled: true, loading: true },
      spinner: true,
    },
  ])(
    "an href link is never disabled and still navigates ($label)",
    ({ props, spinner }) => {
      const rendered = renderButton(
        <Button href={IN_APP} {...props}>
          Open team settings
        </Button>,
      );
      const link = linkOf(rendered);
      // Unchanged by this rule: an anchor carries no disabled state and no
      // aria-busy (the `<button>` branch below is the one that gets both), so
      // a press still navigates.
      expect(link).not.toHaveAttribute("disabled");
      expect(link).not.toHaveAttribute("aria-busy");
      if (spinner) {
        expect(link.querySelector(".btn-spinner")).not.toBeNull();
      } else {
        expect(link.querySelector(".btn-spinner")).toBeNull();
      }
      expect(clickAndReadCanceled(link)).toBe(true);
      expect(pushed).toEqual([IN_APP]);
    },
  );

  it("control: without an href the same props disable the button", () => {
    renderButton(
      <Button disabled loading>
        Open team settings
      </Button>,
    );
    const button = screen.getByRole("button", { name: /Open team settings/ });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });
});
