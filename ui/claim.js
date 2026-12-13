// Provider-panel bridge shell (host-loaded). The host page CSP allows same-origin
// scripts only, so this logic stays in an external file (keyruo/marvis pattern).
// A provider panel hello carries no service address in magpie 0.1.5560; a user
// click navigates THIS iframe to the loopback service. Wails blocks 127.0.0.1
// navigation, so the target host is localhost. No auto-navigation, no auto-claim:
// the two explicit entries only carry a ?view= hint; the service page still asks
// for an account and explicit confirmation before any POST. Real claimed state is
// shown there from live status data — this shell cannot read it (the loopback
// replies carry no CORS headers for the host origin), so no claimed label is
// guessed here.
(async () => {
  const status = document.getElementById("status")
  const entries = [["entry-daily", "?view=daily"], ["entry-redeem", "?view=redeem"], ["open", ""]]
  const fit = () => {
    try {
      const h = Math.ceil(document.body.getBoundingClientRect().height)
      parent.postMessage({ magpie: 1, method: "size", params: { height: Math.max(34, Math.min(120, h)) } }, "*")
    } catch {}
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
    for (const [id, query] of entries) {
      const button = document.getElementById(id)
      button.disabled = false
      button.onclick = () => {
        if (button.disabled) return
        for (const [other] of entries) document.getElementById(other).disabled = true
        parent.postMessage({ magpie: 1, method: "size", params: { height: 560 } }, "*")
        location.replace(`http://localhost:${port}/${query}`)
      }
    }
    fit()
  } catch (error) { status.textContent = String(error?.message || error); fit() }
})()