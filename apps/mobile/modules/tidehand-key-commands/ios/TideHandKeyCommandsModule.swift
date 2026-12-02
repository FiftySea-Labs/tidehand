import ExpoModulesCore
import UIKit

public final class TideHandKeyCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandKeyCommands")

    View(TideHandKeyCommandHostView.self) {
      Prop("language") { (view: TideHandKeyCommandHostView, language: String?) in
        view.setLanguage(language ?? "en")
      }

      Events("onKeyCommand")
    }
  }
}

public final class TideHandKeyCommandHostView: ExpoView {
  let onKeyCommand = EventDispatcher()
  private var language: String = "en"
  private var cachedCommands: [UIKeyCommand] = []

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    rebuildCommands()
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleKeyboardDidHide),
      name: UIResponder.keyboardDidHideNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  public override var canBecomeFirstResponder: Bool {
    return true
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      DispatchQueue.main.async { [weak self] in
        self?.claimFirstResponderIfIdle()
      }
    }
  }

  public override var keyCommands: [UIKeyCommand]? {
    return cachedCommands
  }

  func setLanguage(_ nextLanguage: String) {
    guard language != nextLanguage else { return }
    language = nextLanguage
    rebuildCommands()
  }

  @objc private func handleKeyboardDidHide() {
    DispatchQueue.main.async { [weak self] in
      self?.claimFirstResponderIfIdle()
    }
  }

  private func claimFirstResponderIfIdle() {
    guard let hostWindow = window, hostWindow.isKeyWindow else { return }
    if Self.hasActiveTextInput(in: hostWindow) {
      return
    }
    if !isFirstResponder {
      _ = becomeFirstResponder()
    }
  }

  private static func hasActiveTextInput(in view: UIView) -> Bool {
    if view.isFirstResponder && (view is UITextInput || view is UITextField || view is UITextView) {
      return true
    }
    for subview in view.subviews {
      if hasActiveTextInput(in: subview) {
        return true
      }
    }
    return false
  }

  private func rebuildCommands() {
    let zh = language.lowercased().hasPrefix("zh")
    let specs: [(id: String, input: String, modifiers: UIKeyModifierFlags, title: String)] = [
      ("send", "\r", [.command], zh ? "发送消息" : "Send Message"),
      ("search", "k", [.command], zh ? "搜索" : "Search"),
      ("toggleSidebar", "\\", [.command], zh ? "切换侧边栏" : "Toggle Sidebar"),
      ("newSession", "n", [.command], zh ? "新建会话" : "New Session"),
      ("tabBots", "1", [.command], zh ? "助手" : "BOTs"),
      ("tabFlows", "2", [.command], zh ? "流程" : "Flows"),
      ("tabInbox", "3", [.command], zh ? "待处理" : "Inbox"),
      ("tabSettings", "4", [.command], zh ? "设置" : "Settings"),
      ("escape", UIKeyCommand.inputEscape, [], zh ? "关闭浮层" : "Dismiss"),
    ]

    cachedCommands = specs.map { spec in
      let cmd = UIKeyCommand(
        title: spec.title,
        action: #selector(handleKeyCommand(_:)),
        input: spec.input,
        modifierFlags: spec.modifiers,
        propertyList: spec.id
      )
      if #available(iOS 15.0, *) {
        cmd.wantsPriorityOverSystemBehavior = true
      }
      return cmd
    }
  }

  @objc private func handleKeyCommand(_ sender: UIKeyCommand) {
    guard let commandId = sender.propertyList as? String else { return }
    onKeyCommand(["command": commandId])
  }
}
