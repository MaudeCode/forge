// Run before the stylesheet and deferred app. The site's CSP requires a same-origin script.
(() => {
  let appearance;
  try { appearance = JSON.parse(localStorage.getItem("factoryTheme"))?.appearance; }
  catch { /* Storage unavailable or invalid. Keep the default dark canvas. */ }
  const light = appearance === "light" || (appearance === "system" && matchMedia("(prefers-color-scheme: light)").matches);
  const background = light ? "#fbfbfb" : "#08090a";
  const root = document.documentElement;
  root.style.colorScheme = light ? "light" : "dark";
  root.style.setProperty("--bg", background);
  document.querySelector('meta[name="theme-color"]').content = background;
})();
