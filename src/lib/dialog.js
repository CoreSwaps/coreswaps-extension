let nextId = 1;

function open({ title, text, yes, no, danger, notice }) {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "ask";
    const id = `ask-${nextId++}`;
    box.setAttribute("aria-labelledby", id);

    const head = document.createElement("h2");
    head.id = id;
    head.textContent = title;
    const body = document.createElement("p");
    body.textContent = text;
    const row = document.createElement("div");
    row.className = "row";

    let answer = false;
    const go = document.createElement("button");
    go.type = "button";
    if (danger) go.className = "danger";
    go.textContent = yes;
    go.addEventListener("click", () => { answer = true; box.close(); });
    let back = null;
    if (!notice) {
      back = document.createElement("button");
      back.type = "button";
      back.className = "secondary";
      back.textContent = no || "Cancel";
      back.addEventListener("click", () => box.close());
      row.append(back);
    }
    row.append(go);
    box.append(head, body, row);

    box.addEventListener("close", () => { box.remove(); resolve(answer); });
    document.body.append(box);
    box.showModal();
    (danger && back ? back : go).focus();
  });
}

export function ask({ title, text, yes, no, danger = false }) {
  return open({ title, text, yes, no, danger, notice: false });
}

export async function tell(title, text) {
  await open({ title, text, yes: "Close", danger: false, notice: true });
}
