(() => {
  const slug = location.pathname.split("/").filter(Boolean)[0];
  const endpoint = "/api/state/" + slug;
  let credentialLoaded = false;
  let credential = null;
  let savingToken = false;
  let credentialVersion = 0;
  let panel;
  const controls = new WeakMap();

  const style = document.createElement("style");
  style.textContent = `
    [data-pack-credential] { font: inherit; color: #0b0c10; }
    [data-pack-credential] [hidden] { display: none !important; }
    .pack-token-label { display: block; margin-bottom: 9px; font-family: 'JetBrains Mono', monospace;
      font-size: 10px; letter-spacing: .13em; text-transform: uppercase; color: rgba(11,12,16,.5); }
    .pack-token-input { display: block; width: 100%; box-sizing: border-box; min-height: 90px;
      font: inherit; font-size: 13px; line-height: 1.6; padding: 13px 15px;
      letter-spacing: normal; text-transform: none;
      border: 1px solid #d5d6d9; border-radius: 3px; background: #fbfbfc; color: #0b0c10; resize: vertical; }
    .pack-token-input:focus { outline: 1px solid #0031ff; background: white; }
    .pack-token-actions { display: flex; justify-content: flex-end; margin-top: 10px; }
    .pack-token-button { border: 0; border-radius: 3px; padding: 9px 15px; background: #0b0c10;
      color: white; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
    .pack-token-button:disabled { opacity: .5; cursor: default; }
    .pack-token-help { margin: 8px 0 0; font-size: 13px; line-height: 1.5; color: rgba(11,12,16,.55); }
    .pack-token-error { color: #b42318; }
    .pack-token-row { display: flex; align-items: center; justify-content: space-between; gap: 12px;
      flex-wrap: wrap; padding: 13px 15px; border: 1px solid #e1e2e5; border-radius: 3px;
      background: #fbfbfc; font-size: 14px; }
    .pack-token-summary { color: #626b7d; font-variant-numeric: tabular-nums; }
  `;
  document.head.append(style);

  function updateControl(root) {
    const control = controls.get(root);
    if (!control) return;
    control.entry.hidden = !!credential;
    control.saved.hidden = !credential;
    if (credential) {
      control.input.value = "";
      control.error.textContent = "";
      control.error.hidden = true;
      const date = credential.addedAt && new Date(credential.addedAt);
      const label = date && !Number.isNaN(date.getTime())
        ? "added " + date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
        : "Saved";
      control.summary.textContent = "••••" + (credential.last4 || "") + " · " + label;
    } else {
      control.input.readOnly = !credentialLoaded || savingToken;
      control.button.textContent = !credentialLoaded ? "Loading…" : savingToken ? "Saving…" : "Save token";
      control.button.disabled = !credentialLoaded || savingToken;
    }
  }

  function updateControls() {
    document.querySelectorAll("[data-pack-credential]").forEach(updateControl);
  }

  async function saveCredential(control) {
    if (!credentialLoaded || savingToken || credential) return;
    const token = control.input.value.trim();
    if (!token) {
      control.error.textContent = "Paste your CAPI token first.";
      control.error.hidden = false;
      control.input.focus();
      return;
    }
    savingToken = true;
    credentialVersion++;
    control.error.hidden = true;
    updateControls();
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pack-action": "submit-token" },
        body: JSON.stringify({ token }),
      });
      const data = await response.json();
      if (data.credential && (response.ok || response.status === 409)) {
        credential = data.credential;
        return;
      }
      control.error.textContent = data.error || "Could not save the token. Please try again.";
      control.error.hidden = false;
    } catch {
      control.error.textContent = "Could not save the token. Please try again.";
      control.error.hidden = false;
    } finally {
      savingToken = false;
      credentialVersion++;
      updateControls();
    }
  }

  function mountControls() {
    for (const root of document.querySelectorAll("[data-pack-credential]")) {
      if (controls.has(root)) continue;
      root.innerHTML = `
        <div data-token-entry>
          <label class="pack-token-label">Paste your CAPI token
            <textarea class="pack-token-input" rows="3" placeholder="EAA…" autocomplete="off" spellcheck="false" style="margin-top:9px"></textarea>
          </label>
          <p class="pack-token-help">A correctly copied token runs to roughly 200 characters, with no spaces or line breaks.</p>
          <p class="pack-token-help pack-token-error" data-token-error role="alert" hidden></p>
          <div class="pack-token-actions"><button class="pack-token-button" type="button">Save token</button></div>
        </div>
        <div data-token-saved hidden>
          <div class="pack-token-row" role="status">
            <span>CAPI token</span><span class="pack-token-summary"></span>
          </div>
          <p class="pack-token-help">Only the team can update this token.</p>
        </div>
      `;
      const control = {
        entry: root.querySelector("[data-token-entry]"),
        saved: root.querySelector("[data-token-saved]"),
        input: root.querySelector("textarea"),
        button: root.querySelector("button"),
        error: root.querySelector("[data-token-error]"),
        summary: root.querySelector(".pack-token-summary"),
      };
      controls.set(root, control);
      control.button.addEventListener("click", () => saveCredential(control));
      updateControl(root);
    }
  }
  new MutationObserver(mountControls).observe(document.documentElement, { childList: true, subtree: true });
  mountControls();
  function notice(text) {
    if (!panel?.isConnected) {
      panel = document.createElement("button");
      panel.type = "button";
      panel.style.cssText = "position:fixed;bottom:12px;right:12px;z-index:2147483647;background:#142446;color:white;border:1px solid white;border-radius:10px;padding:12px;cursor:pointer;max-width:90vw";
      document.body.append(panel);
    }
    panel.textContent = text;
    panel.onclick = () => location.reload();
  }
  window.packFetch = async (url, options) => {
    const version = credentialVersion;
    try {
      const response = await fetch(url, options);
      if (!response.ok) throw new Error();
      if (url === endpoint && !savingToken && version === credentialVersion) {
        const data = await response.clone().json();
        credential = data.credential || null;
        credentialLoaded = true;
        updateControls();
      }
      return response;
    } catch {
      notice("Could not sync progress. Click to reload and retry.");
      throw new Error("Progress unavailable");
    }
  };
})();
