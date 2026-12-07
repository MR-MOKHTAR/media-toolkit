---
category: Layout
---

The 44px title bar contains the app name, drag region, theme button, and window
controls. It appears at the top of the app column on every screen.

```jsx
<AppTitleBar
  showTitle={sidebarCollapsed}
  darkMode={darkMode}
  onToggleTheme={toggleDarkMode}
  isMaximized={isMaximized}
  onMinimize={minimize}
  onToggleMaximize={toggleMaximize}
  onClose={close}
/>
```

`showTitle` displays the app name when the sidebar is collapsed. The theme
button switches between light and dark themes. A divider separates it from the
minimise, maximise, and close controls.

`isMaximized` switches the middle window control between maximise and restore.

The title bar follows the app's text direction.

The drag region is a dedicated element inside the bar. If you build custom
chrome, keep the draggable area separate from the controls — marking a container
that holds buttons swallows the clicks on them.
