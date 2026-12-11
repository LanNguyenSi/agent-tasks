/** @vitest-environment jsdom */
/**
 * The sign-in page and the registration switch: "No account yet? Create one"
 * is offered while the instance is open and gone once it says closed. A new
 * file because AuthRedirect.test.tsx covers the redirect decisions only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("../../src/lib/api", () => ({
  getCurrentUser: vi.fn(),
  login: vi.fn(),
  register: vi.fn(),
  discoverSso: vi.fn(),
  getRegistrationOpen: vi.fn(),
}));

import AuthPage from "../../src/app/auth/page";
import { getCurrentUser, getRegistrationOpen, register } from "../../src/lib/api";

beforeEach(() => {
  vi.mocked(getCurrentUser).mockResolvedValue(null);
});
afterEach(cleanup);

describe("sign-in page registration link", () => {
  it("open instance: offers Create one", async () => {
    vi.mocked(getRegistrationOpen).mockResolvedValue(true);
    render(<AuthPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Create one" }));
    // The way back to sign in stays offered in the register form.
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByText(/Already have an account\?/)).toBeTruthy();
  });

  it("closed instance: no Create one, the sign-in form stays", async () => {
    vi.mocked(getRegistrationOpen).mockResolvedValue(false);
    render(<AuthPage />);
    await screen.findByRole("button", { name: "Sign in" });
    await waitFor(() => expect(vi.mocked(getRegistrationOpen)).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Create one" })).toBeNull());
    expect(screen.queryByText(/No account yet\?/)).toBeNull();
    expect(screen.getByRole("link", { name: /Continue with GitHub/ })).toBeTruthy();
    // An ordinary closed page load shows no notice and moves no focus.
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("closed answer arriving after the visitor opened the register form: back to sign in with a notice, focus on the e-mail field, no toggle", async () => {
    let answer: (open: boolean) => void = () => {};
    vi.mocked(getRegistrationOpen).mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    render(<AuthPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Create one" }));
    await screen.findByRole("heading", { name: "Create your account" });
    // A submit the instance refused has left an error on the form.
    vi.mocked(register).mockRejectedValue(new Error("refused"));
    await userEvent.type(screen.getByLabelText(/Name/), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "ada@example.com");
    await userEvent.type(screen.getByLabelText(/Password/), "long-enough-password");
    await userEvent.click(screen.getByRole("button", { name: /Create account/ }));
    await screen.findByRole("alert");

    answer(false);

    await screen.findByRole("heading", { name: "Sign in" });
    expect(screen.queryByRole("button", { name: "Create one" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeNull();
    // The old error is gone; the visitor is told why the form went away, and
    // keeps their place.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Registration is closed");
    expect(document.activeElement).toBe(screen.getByLabelText("Email"));
  });
});
