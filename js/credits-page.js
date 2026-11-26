// Credits page (credits.html) logic.
// ------------------------
// Close / Minimize buttons
// ------------------------
document.querySelector(".windowbtn.close").addEventListener("click", () => {
window.launcherAPI.closeApp();
});

document.querySelector(".windowbtn.minimize").addEventListener("click", () => {
window.launcherAPI.minimizeApp();
});
// ------------------------
// Settings button
// ------------------------
document.querySelector(".windowbtn.settings").addEventListener("click", () => {
window.location.href = "settings.html";
});
