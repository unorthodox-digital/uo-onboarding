(() => {
  const slug = location.pathname.split("/").filter(Boolean)[0];
  const endpoint = "/api/state/" + slug;
  let locked = true;
  let panel;
  function notice(text) {
    if (!panel?.isConnected) {
      panel = document.createElement("button");
      panel.type = "button";
      panel.style.cssText = "position:fixed;bottom:12px;right:12px;z-index:2147483647;background:#142446;color:white;border:1px solid white;border-radius:10px;padding:12px;cursor:pointer;max-width:90vw";
      document.body.append(panel);
    }
    panel.textContent = text;
    panel.onclick = locked ? unlock : () => location.reload();
  }
  async function unlock() {
    const code = prompt("Enter the access code your team sent for this starter pack.");
    if (!code) return;
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json", "x-pack-action": "unlock" },
        body: JSON.stringify(code.trim()),
      });
      if (response.ok) return location.reload();
    } catch {}
    notice("Could not unlock. Check your code and try again.");
  }
  document.addEventListener("beforeinput", event => {
    if (locked) {
      event.preventDefault();
      notice("Enter access code to edit and save");
    } else if (event.target.matches("textarea[data-credential]")) {
      // This is a write-once field. Do not autosave a partial value.
      if (event.target.value || event.inputType !== "insertFromPaste" ||
          !confirm("Save the pasted token? It cannot be changed here.")) {
        event.preventDefault();
        if (!event.target.value && event.inputType !== "insertFromPaste") alert("Paste the complete token in one step.");
      }
    }
  }, true);

  window.packReady = () => !locked;
  window.packFetch = async (url, options) => {
    const saving = options.method === "PUT";
    try {
      const response = await fetch(url, options);
      if (response.status === 403) {
        if (!locked) return location.reload();
        locked = true;
        notice(saving ? "Changes not saved. Enter access code to reload." : "Read only · Enter access code to save progress");
      } else if (!response.ok) {
        throw new Error();
      } else {
        locked = false;
        if (saving) {
          const saved = await response.clone().json();
          const submitted = JSON.parse(options.body).fields.capi;
          if (saved.fields.capi && submitted && submitted !== "Saved") {
            location.reload();
          }
        }
      }
      return response;
    } catch {
      notice("Could not sync progress. Click to reload and retry.");
      throw new Error("Progress unavailable");
    }
  };
})();
