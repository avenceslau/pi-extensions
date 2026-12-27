const form = document.querySelector("form");
const lastChanged = document.querySelector("#last-changed");
const toast = document.querySelector("#toast");

function showLastChanged() {
  lastChanged.textContent = new Date().toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  await fetch("/api/settings", {
    method: "POST",
    body: new FormData(form),
  });

  toast.showPopover();
});

showLastChanged();
