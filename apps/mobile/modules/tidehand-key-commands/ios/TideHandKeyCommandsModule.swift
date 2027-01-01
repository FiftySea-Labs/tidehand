import ExpoModulesCore
import UIKit

public final class TideHandKeyCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandKeyCommands")

    View(TideHandKeyCommandHostView.self) {
      Prop("language") { (view: TideHandKeyCommandHostView, language: String?) in
        view.setLanguage(language ?? "en")
      }

      Prop("scope") { (view: TideHandKeyCommandHostView, scope: String?) in
        view.setScope(scope ?? "root")
      }

      Events("onKeyCommand")
    }
  }
}

public final class TideHandKeyCommandHostView: ExpoView {
  let onKeyCommand = EventDispatcher()
  private var language: String = "en"
  private var scope: String = "root"
  private var cachedCommands: [UIKeyCommand] = []

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    rebuildCommands()
    let center = NotificationCenter.default
    center.addObserver(
      self,
      selector: #selector(handleEditingEnded),
      name: UIResponder.keyboardDidHideNotification,
      object: nil
    )
    center.addObserver(
      self,
      selector: #selector(handleEditingEnded),
      name: UITextView.textDidEndEditingNotification,
      object: nil
    )
    center.addObserver(
      self,
      selector: #selector(handleEditingEnded),
      name: UITextField.textDidEndEditingNotification,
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

  func setScope(_ nextScope: String) {
    let normalized = nextScope == "modal" ? "modal" : "root"
    guard scope != normalized else { return }
    scope = normalized
    rebuildCommands()
  }

  @objc private func handleEditingEnded() {
    DispatchQueue.main.async { [weak self] in
      self?.claimFirstResponderIfIdle()
    }
  }

  private func claimFirstResponderIfIdle() {
    guard let hostWindow = window else { return }
    // For root scope require key window; modal views live in their own presented hierarchy.
    if scope == "root" && !hostWindow.isKeyWindow {
      return
    }
    if Self.findActiveTextInput(in: hostWindow) != nil {
      return
    }
    if !isFirstResponder {
      _ = becomeFirstResponder()
    }
  }

  private static func findActiveTextInput(in view: UIView) -> UIView? {
    if view.isFirstResponder && (view is UITextInput || view is UITextField || view is UITextView) {
      return view
    }
    for subview in view.subviews {
      if let found = findActiveTextInput(in: subview) {
        return found
      }
    }
    return nil
  }

  private func hasActiveMarkedText() -> Bool {
    guard let hostWindow = window,
          let activeView = Self.findActiveTextInput(in: hostWindow),
          let textInput = activeView as? UITextInput else {
      return false
    }
    return textInput.markedTextRange != nil
  }

  private func rebuildCommands() {
    let zh = language.lowercased().hasPrefix("zh")
    let specs: [(id: String, input: String, modifiers: UIKeyModifierFlags, title: String)] =
      scope == "modal"
        ? [
            ("escape", UIKeyCommand.inputEscape, [], zh ? "关闭浮层" : "Dismiss"),
          ]
        : [
            ("send", "\r", [.command], zh ? "发送消息" : "Send Message"),
            ("search", "k", [.command], zh ? "搜索" : "Search"),
            ("toggleSidebar", "\\", [.command], zh ? "切换侧边栏" : "Toggle Sidebar"),
            ("newSession", "n", [.command], zh ? "新建会话" : "New Session"),
            ("prevTurn", UIKeyCommand.inputUpArrow, [.alternate], zh ? "上一轮对话" : "Previous Turn"),
            ("nextTurn", UIKeyCommand.inputDownArrow, [.alternate], zh ? "下一轮对话" : "Next Turn"),
            ("toggleOutline", "o", [.command, .shift], zh ? "目录与轮次导航" : "Outline & Turns"),
            ("tabBots", "1", [.command], zh ? "助手" : "BOTs"),
            ("tabFlows", "2", [.command], zh ? "流程" : "Flows"),
            ("tabProjects", "3", [.command], zh ? "项目" : "Projects"),
            ("tabSettings", "4", [.command], zh ? "设置" : "Settings"),
            ("tabInbox", "i", [.command, .shift], zh ? "待处理" : "Inbox"),
            ("saveDoc", "s", [.command], zh ? "保存文档" : "Save Document"),
            ("toggleEditMode", "e", [.command], zh ? "切换阅读/实时预览" : "Toggle Read / Live Preview"),
            ("closeDocTab", "w", [.command], zh ? "关闭文档标签" : "Close Document Tab"),
            ("historyBack", "[", [.command], zh ? "上一篇文档" : "Previous Document"),
            ("historyForward", "]", [.command], zh ? "下一篇文档" : "Next Document"),
            ("findInDoc", "f", [.command], zh ? "大纲与文内查找" : "Outline & Find in Document"),
            ("formatBold", "b", [.command], zh ? "加粗" : "Bold"),
            ("formatItalic", "i", [.command], zh ? "斜体" : "Italic"),
            ("formatInlineCode", "e", [.command, .shift], zh ? "行内代码" : "Inline Code"),
            ("aiInlineEdit", "j", [.command], zh ? "AI 内联改写" : "AI Inline Edit"),
            ("quoteInChat", "l", [.command, .shift], zh ? "引用选区到对话" : "Quote Selection in Chat"),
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
      // Only request priority over system behavior for explicit Command-modified shortcuts;
      // never steal unmodified Escape from IME composition or Option+Up/Down from text editors.
      if #available(iOS 15.0, *), !spec.modifiers.isEmpty && spec.modifiers.contains(.command) {
        cmd.wantsPriorityOverSystemBehavior = true
      }
      return cmd
    }
  }

  @objc private func handleKeyCommand(_ sender: UIKeyCommand) {
    guard let commandId = sender.propertyList as? String else { return }
    if commandId == "escape" && hasActiveMarkedText() {
      return
    }
    if (commandId == "prevTurn" || commandId == "nextTurn"),
       let hostWindow = window,
       Self.findActiveTextInput(in: hostWindow) != nil {
      return
    }
    onKeyCommand(["command": commandId])
  }
}
