import { AppTitleBar } from "downloader";

const noop = () => {};

export function Default() {
  return (
    <div className="w-full">
      <AppTitleBar
        showTitle
        darkMode
        onToggleTheme={noop}
        isMaximized={false}
        onMinimize={noop}
        onToggleMaximize={noop}
        onClose={noop}
      />
    </div>
  );
}

export function AboveContent() {
  return (
    <div className="flex w-full flex-col bg-canvas">
      <AppTitleBar
        showTitle
        darkMode={false}
        onToggleTheme={noop}
        isMaximized={false}
        onMinimize={noop}
        onToggleMaximize={noop}
        onClose={noop}
      />
      <div className="flex flex-col gap-1 p-4">
        <p className="text-xl font-medium text-fg">Download</p>
      </div>
    </div>
  );
}
