// 点击扩展图标时，打开或聚焦全屏工作台标签页（避免弹窗关闭丢失数百个标签页的处理进度）
chrome.action.onClicked.addListener(async () => {
  const dashboardUrl = chrome.runtime.getURL("dashboard.html");
  try {
    const existingTabs = await chrome.tabs.query({ url: `${dashboardUrl}*` });
    if (existingTabs.length > 0) {
      const tab = existingTabs[0];
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return;
    }
  } catch {
    // 若已有窗口或查询异常，回退新建工作台标签页
  }
  await chrome.tabs.create({ url: dashboardUrl });
});
