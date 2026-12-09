// Opening the side panel through setPanelBehavior would make Chrome skip the
// activeTab grant for the page, so the panel could not read it. Handle the
// action click ourselves: Chrome grants activeTab, then we open the panel.
const disableActionPanelBehavior = () => {
  chrome.sidePanel
    .setPanelBehavior({openPanelOnActionClick: false})
    .catch(() => {});
};

disableActionPanelBehavior();
chrome.runtime.onInstalled.addListener(disableActionPanelBehavior);
chrome.runtime.onStartup.addListener(disableActionPanelBehavior);

chrome.action.onClicked.addListener((tab) => {
  if (!tab.windowId) {
    return;
  }
  chrome.sidePanel.open({windowId: tab.windowId}).catch(() => {});
});
