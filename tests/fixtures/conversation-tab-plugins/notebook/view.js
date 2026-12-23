const page = document.createElement("main");
page.innerHTML = `<h1>Notebook</h1><p id="lines"></p><input id="line" aria-label="Line"><button id="write">Write</button>`;
document.body.append(page);
window.mirador.onState(({ lines }) => (document.getElementById("lines").textContent = lines.length > 0 ? lines.join(", ") : "Nothing written"));
document.getElementById("write").addEventListener("click", () => window.mirador.send(document.getElementById("line").value));
