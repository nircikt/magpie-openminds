// Provider-panel bridge shell (host-loaded). The host page CSP allows same-origin
// scripts only, so this logic stays in an external file (keyruo/marvis pattern).
// A provider panel hello carries no service address in magpie 0.1.5560; a user
// click navigates THIS iframe to the loopback service. Wails blocks 127.0.0.1
// navigation, so the target host is localhost. No auto-navigation, no auto-claim:
// the entries only carry a ?view= hint, and a pasted benefit code rides along only
// to the redeem view, where the service page clears it from the URL and still
// asks for an explicit confirmation before any POST. Real claimed state is shown
// there from live status data — this shell cannot read it (the loopback replies
// carry no CORS headers for the host origin), so no claimed label is guessed here.
(async () => {
  const status = document.getElementById("status")
  const code = document.getElementById("code")
  const post = () => {
    try {
      const h = Math.ceil(document.body.getBoundingClientRect().height)
      parent.postMessage({ magpie: 1, method: "size", params: { height: Math.max(34, Math.min(160, h)) } }, "*")
    } catch {}
  }
  // The host applies the height asynchronously; post once now, once after layout,
  // and once after fonts settle so the two-row entry is never clipped. Both
  // follow-ups are optional: a bare host/webview without rAF or timers still gets
  // the immediate measurement instead of throwing out of the entry shell.
  const fit = () => {
    post()
    try { if (typeof requestAnimationFrame === "function") requestAnimationFrame(post) } catch {}
    try { if (typeof setTimeout === "function") setTimeout(post, 250) } catch {}
  }
  try {
    await magpie.ready
    // GUI provider IDs are namespaced by the host; auth storage still uses openminds.
    if (!["openminds", "openminds-plugin"].includes(magpie.context?.provider?.id)) throw new Error("请在 OpenMinds 设置中打开领取入口")
    const options = await magpie.options.get()
    if (options?.ui === false) { status.textContent = "领取页面已在插件选项中关闭"; fit(); return }
    const raw = options?.uiPort
    const port = raw === undefined || raw === null || raw === "" ? 3498 : (typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("uiPort 必须是 1–65535 整数")
    const base = `http://localhost:${port}/`
    // One navigation per shell lifetime: after the push a second click (or a
    // disabled control being poked directly) must be a no-op rather than a second
    // navigation from a page the user already left.
    let gone = false
    const go = (query) => {
      if (gone) return
      gone = true
      for (const id of ["entry-import", "entry-daily", "entry-redeem", "open"]) document.getElementById(id).disabled = true
      if (code) code.disabled = true
      parent.postMessage({ magpie: 1, method: "size", params: { height: 560 } }, "*")
      // assign, not replace: the service page's「收起」walks one step back to this
      // two-row entry (and with it the small height) instead of dead-ending.
      location.assign(base + query)
    }
    // Coming back (bfcache or a fresh load) re-arms the entry and re-measures, so
    // the card shrinks again after「收起」rather than keeping the service height.
    const reset = () => {
      gone = false
      for (const id of ["entry-import", "entry-daily", "entry-redeem", "open"]) {
        const node = document.getElementById(id)
        if (node) node.disabled = false
      }
      if (code) code.disabled = false
      fit()
    }
    try {
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("pageshow", (event) => { if (event && event.persisted) reset() })
      }
    } catch {}
    // A pasted code goes straight to the redeem view; the code is not kept here and
    // the service page strips it from the address bar once it fills the field.
    // An empty field still opens the redeem view, so the entry never dead-ends.
    const redeem = () => {
      const value = ((code && code.value) || "").trim()
      go(value ? "?view=redeem&code=" + encodeURIComponent(value) : "?view=redeem")
    }
    if (code) {
      code.disabled = false
      code.onkeydown = (event) => { if (event.key === "Enter") { event.preventDefault(); redeem() } }
    }
    document.getElementById("entry-redeem").disabled = false
    document.getElementById("entry-redeem").onclick = redeem
    document.getElementById("entry-import").disabled = false
    document.getElementById("entry-import").onclick = () => go("?import=1")
    document.getElementById("entry-daily").disabled = false
    document.getElementById("entry-daily").onclick = () => go("?view=daily")
    document.getElementById("open").disabled = false
    document.getElementById("open").onclick = () => go("")
    fit()
  } catch (error) { status.textContent = String(error?.message || error); fit() }
})()
