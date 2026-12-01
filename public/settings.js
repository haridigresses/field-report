const seatsEl = document.querySelector("#seats");
// Tabs: #models (default) and #projects.
function showTab() {
  const active = location.hash === "#projects" ? "projects" : "models";
  for (const tab of document.querySelectorAll(".tab")) tab.hidden = tab.id !== `tab-${active}`;
  for (const link of document.querySelectorAll(".tabs a")) link.setAttribute("aria-selected", String(link.dataset.tab === active));
}
addEventListener("hashchange", showTab);
showTab();

const statusEl = document.querySelector("#status");
const sourceEl = document.querySelector("#source");
const modelsEl = document.querySelector("#models");
const placeholdersEl = document.querySelector("#placeholders");
let roles = [];
let purposes = {};
// Rows keep insertion order; seats hold model ids, and purpose is listed like
// a seat. panel is the seats an MRR runs by default.
let models = [];
let seats = {};
let panel = new Set();
const lists = () => [...roles, "purpose"];

const escape = (value = "") => String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

function status(text, kind = "") { statusEl.textContent = text; statusEl.className = kind; }

function load(data) {
  roles = data.roles || roles;
  purposes = data.purposes || purposes;
  const raw = data.raw || {};
  models = Object.entries(raw.models && typeof raw.models === "object" ? raw.models : {}).map(([id, entry]) => ({ id, saved: id, launch: entry?.launch || "" }));
  seats = Object.fromEntries(roles.map((role) => [role, Array.isArray(raw.seats?.[role]) ? raw.seats[role].map(String) : []]));
  seats.purpose = Array.isArray(raw.purpose) ? raw.purpose.map(String) : [];
  panel = new Set(Array.isArray(raw.panel) ? raw.panel : []);
  if (data.placeholders) placeholdersEl.innerHTML = Object.entries(data.placeholders).map(([name, text]) => `<div><dt><code>{${escape(name)}}</code></dt><dd>${escape(text)}</dd></div>`).join("");
  sourceEl.textContent = data.exists ? `Editing ${data.path}` : `No config at ${data.path} yet. These are the shipped defaults; Save creates the file.`;
  render();
  if (data.error) status(`The file on disk has a problem: ${data.error}`, "warn");
}

function render() { renderModels(); renderSeats(); }

function renderModels() {
  modelsEl.innerHTML = `
    <table>
      <thead><tr><th>Model id</th><th>Launch command</th><th></th></tr></thead>
      <tbody>${models.map((model, index) => `
        <tr data-index="${index}">
          <td><input data-field="id" value="${escape(model.id)}" placeholder="e.g. claude-opus-5-5" aria-label="Model id"></td>
          <td><textarea data-field="launch" rows="2" aria-label="Launch command">${escape(model.launch)}</textarea></td>
          <td class="actions"><button data-action="remove-model" aria-label="Remove">Remove</button></td>
        </tr>`).join("")}
      </tbody>
    </table>
    <button data-action="add-model">Add model</button>`;
}

function renderSeats() {
  seatsEl.innerHTML = lists().map((role) => `
    <h3>${escape(role)}</h3>
    <p class="quiet">${escape(purposes[role] || "")}</p>
    ${roles.includes(role) ? `<label><input type="checkbox" data-panel="${escape(role)}" ${panel.has(role) ? "checked" : ""}> Runs on every MRR</label>` : ""}
    <table>
      <tbody>${seats[role].map((id, index) => `
        <tr data-role="${escape(role)}" data-index="${index}">
          <td class="quiet">${index === 0 ? "default" : "fallback"}</td>
          <td><select data-field="seat" aria-label="Model">${[...new Set([id, ...models.map((model) => model.id)])].map((option) => `<option ${option === id ? "selected" : ""}>${escape(option)}</option>`).join("")}</select></td>
          <td class="actions">
            <button data-action="up" ${index === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
            <button data-action="down" ${index === seats[role].length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
            <button data-action="remove" aria-label="Remove">Remove</button>
          </td>
        </tr>`).join("")}
      </tbody>
    </table>
    <button data-action="add" data-role="${escape(role)}">Add model</button>`).join("");
}

modelsEl.addEventListener("input", (event) => {
  const row = event.target.closest("tr[data-index]");
  if (row && event.target.dataset.field) models[Number(row.dataset.index)][event.target.dataset.field] = event.target.value;
});
// A finished rename (on change, not each keystroke, so ids sharing a prefix
// never merge) carries into the seats that list the model. Only the seats
// re-render, so focus stays where tabbing put it.
modelsEl.addEventListener("change", (event) => {
  const row = event.target.closest("tr[data-index]");
  if (!row || event.target.dataset.field !== "id") return;
  const model = models[Number(row.dataset.index)];
  const now = model.id.trim();
  if (model.saved && model.saved !== now) for (const role of lists()) seats[role] = seats[role].map((id) => (id === model.saved ? now : id));
  model.saved = now;
  renderSeats();
});
modelsEl.addEventListener("click", (event) => {
  const action = event.target.dataset.action;
  if (action === "add-model") models.push({ id: "", launch: "" });
  if (action === "remove-model") models.splice(Number(event.target.closest("tr").dataset.index), 1);
  if (action) render();
});

seatsEl.addEventListener("change", (event) => {
  if (event.target.dataset.panel) return event.target.checked ? panel.add(event.target.dataset.panel) : panel.delete(event.target.dataset.panel);
  const row = event.target.closest("tr[data-role]");
  if (row && event.target.dataset.field === "seat") seats[row.dataset.role][Number(row.dataset.index)] = event.target.value;
});
seatsEl.addEventListener("click", (event) => {
  const action = event.target.dataset.action;
  if (!action) return;
  if (action === "add") {
    const list = seats[event.target.dataset.role];
    const next = models.map((model) => model.id).find((id) => id && !list.includes(id));
    if (next) list.push(next);
    return render();
  }
  const row = event.target.closest("tr[data-role]");
  const list = seats[row.dataset.role];
  const index = Number(row.dataset.index);
  if (action === "remove") list.splice(index, 1);
  if (action === "up") [list[index - 1], list[index]] = [list[index], list[index - 1]];
  if (action === "down") [list[index + 1], list[index]] = [list[index], list[index + 1]];
  render();
});

function draft() {
  const ids = models.map((model) => model.id.trim());
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate != null) throw new Error(`model id ${JSON.stringify(duplicate)} is listed twice`);
  return {
    schemaVersion: 2,
    models: Object.fromEntries(models.map((model) => [model.id.trim(), { launch: model.launch.trim() }])),
    // A seat with no models is left out; the panel's seats must list some.
    seats: Object.fromEntries(roles.filter((role) => seats[role].length).map((role) => [role, seats[role].map((id) => id.trim())])),
    panel: roles.filter((role) => panel.has(role)),
    purpose: seats.purpose.map((id) => id.trim())
  };
}

async function save() {
  let body;
  try { body = JSON.stringify(draft()); } catch (error) { return status(`Not saved: ${error.message}`, "warn"); }
  status("Saving…");
  const response = await fetch("/api/config", { method: "POST", headers: { "content-type": "application/json" }, body });
  const data = await response.json();
  if (!response.ok) { status(`Not saved: ${data.error}`, "warn"); return statusEl.scrollIntoView({ block: "nearest" }); }
  load({ ...data, roles, purposes });
  status("Saved. New briefs use these models and commands; recorded reviews keep theirs.", "good");
  statusEl.scrollIntoView({ block: "nearest" });
}
for (const button of document.querySelectorAll(".save")) button.addEventListener("click", save);

const response = await fetch("/api/config");
const data = await response.json();
if (!response.ok) status(data.error, "warn"); else load(data);

// Projects
const projectsEl = document.querySelector("#project-list");
const projectStatusEl = document.querySelector("#project-status");
let projects = [];
let todoServices = [];
let planServices = [];
const SERVICE_LABELS = { github: "GitHub Issues", linear: "Linear", notion: "Notion", ref: "Ref", repo: "Repository (docs/plans/)" };
// Each service's location is free text; the placeholder says what it means there.
const TODO_PLACEHOLDERS = { github: "owner/repo, label (blank: this project's repo)", linear: "team and label, e.g. ENG, agent-todo", notion: "database or page", ref: "parent ref" };
const PLAN_PLACEHOLDERS = { linear: "team or project", notion: "page or database", ref: "parent ref" };
const serviceSelect = (field, services, current) => `<select data-field="${field}">${services.map((service) => `<option value="${escape(service)}" ${service === current ? "selected" : ""}>${escape(SERVICE_LABELS[service] || service)}</option>`).join("")}</select>`;

function projectStatus(text, kind = "") { projectStatusEl.textContent = text; projectStatusEl.className = kind; }

function renderProjects() {
  if (!projects.length) { projectsEl.innerHTML = `<p class="quiet">No projects yet. Add one with <code>fr project add</code>.</p>`; return; }
  projectsEl.innerHTML = projects.map((project) => `
    <div class="project" data-id="${escape(project.id)}">
      <div class="project-head">
        <strong>${escape(project.id)}</strong>
        <small class="${project.repoExists ? "quiet" : "warn"}">${escape(project.repoPath)}${project.repoExists ? "" : " — folder not found"}</small>
      </div>
      <div class="project-fields">
        <label>GitHub repo <input data-field="githubRepo" value="${escape(project.githubRepo || "")}" placeholder="owner/name"></label>
        <label>Base branch <input data-field="baseBranch" value="${escape(project.baseBranch || "main")}"></label>
        <label>Todos go to ${serviceSelect("todoService", todoServices, project.todos.service)}</label>
        <label class="todo-reference">Todo location <input data-field="todoReference" value="${escape(project.todos.reference || "")}" placeholder="${escape(TODO_PLACEHOLDERS[project.todos.service] || "")}"></label>
      </div>
      <div class="project-fields plans-fields">
        <label>Plans live in ${serviceSelect("planService", planServices, project.plans.service)}</label>
        <label class="plan-reference" ${project.plans.service === "repo" ? "hidden" : ""}>Plan location <input data-field="planReference" value="${escape(project.plans.reference || "")}" placeholder="${escape(PLAN_PLACEHOLDERS[project.plans.service] || "")}"></label>
      </div>
      <div class="project-actions"><button data-action="save-project">Save project</button><button data-action="remove-project">Remove</button></div>
    </div>`).join("");
}

projectsEl.addEventListener("change", (event) => {
  const card = event.target.closest(".project");
  const field = event.target.dataset.field;
  // A new service means a new location; a repository plan has none.
  if (field === "todoService") {
    const input = card.querySelector('[data-field="todoReference"]');
    input.value = "";
    input.placeholder = TODO_PLACEHOLDERS[event.target.value] || "";
  }
  if (field === "planService") {
    const input = card.querySelector('[data-field="planReference"]');
    input.value = "";
    input.placeholder = PLAN_PLACEHOLDERS[event.target.value] || "";
    card.querySelector(".plan-reference").hidden = event.target.value === "repo";
  }
});

async function projectRequest(path, payload, done) {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data = await response.json();
  if (!response.ok) return projectStatus(`Not saved: ${data.error}`, "warn");
  projects = data.projects;
  todoServices = data.todoServices || todoServices;
  planServices = data.planServices || planServices;
  renderProjects();
  projectStatus(done, "good");
}

projectsEl.addEventListener("click", async (event) => {
  const action = event.target.dataset.action;
  if (!action) return;
  const card = event.target.closest(".project");
  const project = projects.find((item) => item.id === card.dataset.id);
  const value = (field) => card.querySelector(`[data-field="${field}"]`).value.trim();
  if (action === "remove-project") {
    if (!confirm(`Remove ${project.id} and its review records? This cannot be undone.`)) return;
    return projectRequest("/api/projects/remove", { id: project.id }, `Removed ${project.id}.`);
  }
  const destination = (service, reference) => (value(reference) ? { service: value(service), reference: value(reference) } : { service: value(service), clearReference: true });
  return projectRequest("/api/projects/update", { id: project.id, githubRepo: value("githubRepo"), baseBranch: value("baseBranch"), todos: destination("todoService", "todoReference"), plans: destination("planService", "planReference") }, `Saved ${project.id}.`);
});

const projectResponse = await fetch("/api/projects");
const projectData = await projectResponse.json();
if (projectResponse.ok) { projects = projectData.projects; todoServices = projectData.todoServices; planServices = projectData.planServices; renderProjects(); } else projectStatus(projectData.error, "warn");
