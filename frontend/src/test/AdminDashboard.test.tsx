import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import AdminPage from "@/app/admin/page";
import { I18nProvider } from "@/lib/i18n";
import { adminConfig, installAdminDialogs, serveAdmin } from "./admin-fixtures";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
const renderPage = () => render(<I18nProvider><AdminPage /></I18nProvider>);

beforeEach(() => {
  vi.restoreAllMocks(); push.mockReset(); localStorage.clear();
  installAdminDialogs();
});
afterEach(() => vi.unstubAllGlobals());

describe("System configuration navigation and persistence", () => {
  it("uses four flat destinations and no non-interactive category labels", async () => {
    serveAdmin(); renderPage();
    await screen.findByRole("heading", { name: "Your providers" });
    const nav = screen.getByRole("navigation", { name: "Configuration sections" });
    expect(within(nav).getAllByRole("button")).toHaveLength(4);
    expect(nav.querySelectorAll(":scope > button")).toHaveLength(4);
    expect(within(nav).queryByText("General")).not.toBeInTheDocument();
    expect(within(nav).queryByText("Advanced")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Configuration sections" }).querySelector("optgroup")).toBeNull();
    fireEvent.click(within(nav).getByRole("button", { name: "File storage" }));
    expect(within(nav).getByRole("button", { name: "File storage" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("button", { name: "Models & providers" })).not.toHaveAttribute("aria-current");
    expect(screen.queryByText("No unsaved changes.")).not.toBeInTheDocument();
  });

  it("keeps read-only source information separate from editable-form footers", async () => {
    serveAdmin(); renderPage();
    await screen.findByRole("heading", { name: "Your providers" });
    fireEvent.click(screen.getByRole("button", { name: "Configuration source" }));
    expect(screen.getByText(/To change the source, restart/)).toBeVisible();
    expect(screen.queryByText("Changes save to the backend's local .env file")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save|Cancel/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Secret setup guide" })).toBeVisible();
    expect(screen.queryByText("Infisical environment")).not.toBeInTheDocument();
    expect(screen.queryByText("Doppler configuration")).not.toBeInTheDocument();
  });

  it("renders real forms without a static port or preview toolbar and skips system diagnostics", async () => {
    const { fetcher } = serveAdmin(); renderPage();
    await screen.findByRole("heading", { name: "Your providers" });
    expect(screen.getByText("System configuration")).toBeInTheDocument();
    expect(screen.queryByLabelText("Main answer: model ID")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fixture connection" })).toBeInTheDocument();
    expect(screen.queryByText(/Port 2027|Preview state|Universal.*Vault/)).not.toBeInTheDocument();
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["http://localhost:8000/admin/config"]);
    for (const label of ["File storage", "Document search", "Configuration source"]) fireEvent.click(screen.getByRole("button", { name: label }));
    expect(fetcher.mock.calls).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "System status" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "System status" })).not.toBeInTheDocument();
  });

  it.each(["doppler", "infisical"] as const)("keeps %s runtime and local-file warnings visible across sections", async (provider) => {
    const config = structuredClone(adminConfig);
    config.persistence = { mode: "runtime", active_provider: provider, has_local_env: true };
    const { fetcher } = serveAdmin(config); renderPage();
    await screen.findByRole("region", { name: "Configuration persistence" });
    for (const label of ["File storage", "Document search", "Configuration source"]) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(screen.getByRole("note", { name: "Local credentials notice" })).toHaveTextContent("missing values may still load from this file");
    }
    expect(screen.getByText("Active provider").nextElementSibling).toHaveTextContent(provider === "doppler" ? "Doppler" : "Infisical");
    expect(screen.getByText("This process only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save|Connect|Purge/ })).not.toBeInTheDocument();
    expect(fetcher.mock.calls).toHaveLength(1);
  });

  it("keeps missing persistence unknown and makes no zero-disk privacy claim", async () => {
    const config = structuredClone(adminConfig); delete config.persistence;
    serveAdmin(config); renderPage(); await screen.findByText("Persistence status unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Configuration source" }));
    expect(screen.getAllByText("Not reported")).toHaveLength(3);
    expect(screen.queryByText("Local configuration")).not.toBeInTheDocument();
    expect(screen.queryByText(/zero.disk/i)).not.toBeInTheDocument();
  });

  it("offers Stay or Discard for section navigation and protects browser unload", async () => {
    serveAdmin(); renderPage(); await screen.findByRole("heading", { name: "Your providers" });
    fireEvent.change(screen.getByLabelText("Quick tasks: model ID"), { target: { value: "draft-model" } });
    const unload = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "File storage" }));
    fireEvent.click(screen.getByRole("button", { name: "Stay here" }));
    expect(screen.getByLabelText("Quick tasks: model ID")).toHaveValue("draft-model");
    fireEvent.change(screen.getByRole("combobox", { name: "Configuration sections" }), { target: { value: "storage" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.getByRole("heading", { name: "Storage location" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Models & providers" }));
    expect(screen.getByLabelText("Quick tasks: model ID")).toHaveValue("quick-model");
  });

  it("opens the workspace in the current tab and protects unsaved routing changes", async () => {
    const { fetcher } = serveAdmin(); renderPage(); await screen.findByRole("heading", { name: "Your providers" });
    const workspace = screen.getByRole("link", { name: "Open workspace" });
    expect(workspace).toHaveAttribute("href", "/");
    expect(workspace).not.toHaveAttribute("target");
    fireEvent.change(screen.getByLabelText("Quick tasks: model ID"), { target: { value: "draft-model" } });
    fireEvent.click(workspace);
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stay here" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Quick tasks: model ID")).toHaveValue("quick-model");
    expect(fetcher.mock.calls).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Quick tasks: model ID"), { target: { value: "another-draft" } });
    fireEvent.click(workspace);
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(push).toHaveBeenCalledWith("/");
  });


  it("retries a failed configuration load", async () => {
    const { fetcher } = serveAdmin(); fetcher.mockRejectedValueOnce(new TypeError("Offline"));
    renderPage(); await screen.findByText(/Configuration could not be loaded/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("heading", { name: "Your providers" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

});
