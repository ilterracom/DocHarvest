const exportBtn = document.getElementById("exportBtn");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");
const modeEl = document.getElementById("mode");

let activeRunId = null;

function appendLog(line) {
  const timestamp = new Date().toLocaleTimeString();
  logEl.textContent = `${logEl.textContent}[${timestamp}] ${line}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text) {
  statusEl.textContent = text;
}

async function startExport() {
  exportBtn.disabled = true;
  logEl.textContent = "";
  setStatus("Starting export...");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab?.id) {
      throw new Error("Active tab is not available.");
    }

    const response = await chrome.runtime.sendMessage({
      type: "DOC_HARVEST_START_EXPORT",
      tabId: tab.id,
      mode: modeEl.value
    });

    if (!response?.ok) {
      throw new Error(response?.error || "Unable to start export.");
    }

    activeRunId = response.runId;
    appendLog(`Run started: ${activeRunId}`);
  } catch (error) {
    setStatus("Failed to start export");
    appendLog(`Error: ${error.message}`);
    exportBtn.disabled = false;
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "DOC_HARVEST_PROGRESS") {
    return;
  }

  if (activeRunId && message.runId !== activeRunId) {
    return;
  }

  setStatus(message.status || "Working...");
  if (message.logLine) {
    appendLog(message.logLine);
  }

  if (message.done) {
    exportBtn.disabled = false;
  }
});

async function restoreLastStatus() {
  const { docHarvestLastStatus } = await chrome.storage.local.get("docHarvestLastStatus");
  if (!docHarvestLastStatus) {
    return;
  }

  activeRunId = docHarvestLastStatus.runId || null;
  setStatus(docHarvestLastStatus.status || "Ready");

  if (Array.isArray(docHarvestLastStatus.logLines)) {
    logEl.textContent = `${docHarvestLastStatus.logLines.join("\n")}\n`;
    logEl.scrollTop = logEl.scrollHeight;
  }

  if (docHarvestLastStatus.done) {
    exportBtn.disabled = false;
  } else if (docHarvestLastStatus.runId) {
    exportBtn.disabled = true;
  }
}

exportBtn.addEventListener("click", startExport);
restoreLastStatus();
