const sites = document.getElementById("sites");
const empty = document.getElementById("empty");

function render(grants) {
  empty.hidden = grants.length > 0;
  sites.replaceChildren(
    ...grants.map(({ origin, devices }) => {
      const section = document.createElement("section");
      const heading = document.createElement("h2");
      heading.textContent = origin;
      const list = document.createElement("ul");
      for (const device of devices) {
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = device.name;
        const ids = document.createElement("span");
        ids.className = "note";
        ids.textContent = `${hex4(device.vendorId)}:${hex4(device.productId)}${device.remembered ? "" : " · until unplugged"}`;
        const remove = document.createElement("button");
        remove.textContent = "Remove";
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          render(await chrome.runtime.sendMessage({ type: "revoke", origin, key: device.key }));
        });
        const item = document.createElement("li");
        item.append(name, ids, remove);
        list.append(item);
      }
      section.append(heading, list);
      return section;
    }),
  );
}

const hex4 = (number) => number.toString(16).padStart(4, "0");

chrome.runtime.sendMessage({ type: "grants" }).then(render);
