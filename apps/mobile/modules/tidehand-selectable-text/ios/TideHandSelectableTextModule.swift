import ExpoModulesCore
import Foundation
import UIKit

/// Read-only UITextView subclass that strips object replacement / word-joiner characters
/// whenever the user triggers system Copy.
final class TideHandReadOnlyTextView: UITextView {
  override func copy(_ sender: Any?) {
    let range = self.selectedRange
    let nsText = (self.text ?? "") as NSString
    if range.location != NSNotFound, range.length > 0, NSMaxRange(range) <= nsText.length {
      let clean = sanitizeSelectableText(nsText.substring(with: range))
      UIPasteboard.general.string = clean
      return
    }
    super.copy(sender)
  }
}

private func buildContentSignature(
  segments: [SelectableSegmentInput],
  paletteDict: [String: Any]?,
  baseFontSize: CGFloat,
  lineHeightOverride: CGFloat?,
  traitCollection: UITraitCollection?
) -> String {
  var hasher = Hasher()
  hasher.combine(segments.count)
  for seg in segments {
    hasher.combine(seg.text)
    hasher.combine(seg.style)
    hasher.combine(Int(seg.indent.rounded()))
    hasher.combine(Int(seg.hangingIndent.rounded()))
    hasher.combine(Int(seg.paragraphSpacingBefore.rounded()))
    hasher.combine(seg.linkUrl ?? "")
  }
  if let dict = paletteDict {
    for key in dict.keys.sorted() {
      hasher.combine(key)
      hasher.combine(dict[key] as? String ?? "")
    }
  }
  hasher.combine(Int((baseFontSize * 10).rounded()))
  hasher.combine(Int(((lineHeightOverride ?? 0) * 10).rounded()))
  hasher.combine(Int((resolvedSelectableDynamicTypeScale(compatibleWith: traitCollection) * 100).rounded()))
  return "\(segments.count):\(hasher.finalize())"
}

private func safeSliceUtf16(_ text: String, range: NSRange) -> String {
  let ns = text as NSString
  guard range.location != NSNotFound, range.length > 0 else { return "" }
  let start = max(0, min(range.location, ns.length))
  let end = max(start, min(range.location + range.length, ns.length))
  guard end > start else { return "" }
  return sanitizeSelectableText(ns.substring(with: NSRange(location: start, length: end - start)))
}

// MARK: - Full-Document Scrollable Selectable View (MobileTextSelectionSheet)

public final class TideHandSelectableTextModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandSelectableText")

    View(TideHandSelectableDocumentView.self) {
      Prop("segments") { (view: TideHandSelectableDocumentView, segments: [[String: Any]]?) in
        view.updateSegments(segments)
      }

      Prop("themePalette") { (view: TideHandSelectableDocumentView, palette: [String: Any]?) in
        view.updateThemePalette(palette)
      }

      Prop("baseFontSize") { (view: TideHandSelectableDocumentView, size: Double?) in
        view.updateBaseFontSize(CGFloat(size ?? 15.0))
      }

      Prop("bottomInset") { (view: TideHandSelectableDocumentView, inset: Double?) in
        view.updateBottomInset(CGFloat(inset ?? 28.0))
      }

      Prop("menuActions") { (view: TideHandSelectableDocumentView, actions: [[String: Any]]?) in
        view.updateMenuActions(actions)
      }

      Prop("command") { (view: TideHandSelectableDocumentView, command: [String: Any]?) in
        view.handleCommand(command)
      }

      Events("onSelectionChange", "onMenuAction", "onLinkPress")
    }
  }
}

public final class TideHandSelectableDocumentView: ExpoView, UITextViewDelegate {
  let onSelectionChange = EventDispatcher()
  let onMenuAction = EventDispatcher()
  let onLinkPress = EventDispatcher()

  private let textView = TideHandReadOnlyTextView()
  private var segments: [SelectableSegmentInput] = []
  private var paletteDict: [String: Any]?
  private var palette = SelectableThemePalette.from(dict: nil)
  private var baseFontSize: CGFloat = 15.0
  private var bottomInset: CGFloat = 28.0
  private var menuActions: [SelectableMenuActionInput] = []
  private var lastContentSignature: String = ""
  private var lastCommandSeq: Int = 0
  private var pendingSelectionDispatch: DispatchWorkItem?
  private var lastEmittedRange: NSRange = NSRange(location: 0, length: 0)
  private var lastEmittedHasSelection: Bool = false

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    textView.backgroundColor = .clear
    textView.isEditable = false
    textView.isSelectable = true
    textView.isScrollEnabled = true
    textView.alwaysBounceVertical = true
    textView.showsVerticalScrollIndicator = true
    textView.dataDetectorTypes = []
    textView.textContainer.lineFragmentPadding = 0
    textView.textContainerInset = UIEdgeInsets(top: 16, left: 18, bottom: bottomInset, right: 18)
    textView.delegate = self
    addSubview(textView)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    if textView.frame != bounds {
      textView.frame = bounds
    }
  }

  public override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if previousTraitCollection?.preferredContentSizeCategory != traitCollection.preferredContentSizeCategory {
      applyAttributedTextIfNeeded()
    }
  }

  func updateSegments(_ raw: [[String: Any]]?) {
    segments = parseSelectableSegments(raw)
    applyAttributedTextIfNeeded()
  }

  func updateThemePalette(_ raw: [String: Any]?) {
    paletteDict = raw
    palette = SelectableThemePalette.from(dict: raw)
    textView.tintColor = palette.selectionTint
    textView.linkTextAttributes = [
      .foregroundColor: palette.text,
      .underlineStyle: NSUnderlineStyle.single.rawValue,
      .underlineColor: palette.quoteBorder,
    ]
    applyAttributedTextIfNeeded()
  }

  func updateBaseFontSize(_ size: CGFloat) {
    baseFontSize = max(11, min(32, size))
    applyAttributedTextIfNeeded()
  }

  func updateBottomInset(_ inset: CGFloat) {
    bottomInset = max(16, inset)
    textView.textContainerInset = UIEdgeInsets(top: 16, left: 18, bottom: bottomInset, right: 18)
  }

  func updateMenuActions(_ raw: [[String: Any]]?) {
    menuActions = parseMenuActions(raw)
  }

  func handleCommand(_ raw: [String: Any]?) {
    guard
      let raw = raw,
      let seq = (raw["seq"] as? NSNumber)?.intValue,
      seq > lastCommandSeq,
      let kind = raw["kind"] as? String
    else { return }
    lastCommandSeq = seq

    if kind == "clear" {
      textView.selectedTextRange = nil
      emitSelectionImmediately(range: NSRange(location: 0, length: 0))
    } else if kind == "select_all" {
      let length = ((textView.text ?? "") as NSString).length
      guard length > 0 else { return }
      textView.becomeFirstResponder()
      textView.selectedRange = NSRange(location: 0, length: length)
      emitSelectionImmediately(range: textView.selectedRange)
    }
  }

  private func applyAttributedTextIfNeeded() {
    let signature = buildContentSignature(
      segments: segments,
      paletteDict: paletteDict,
      baseFontSize: baseFontSize,
      lineHeightOverride: nil,
      traitCollection: traitCollection
    )
    if signature == lastContentSignature {
      return
    }
    lastContentSignature = signature
    textView.attributedText = buildSelectableAttributedString(
      segments: segments,
      palette: palette,
      baseFontSize: baseFontSize,
      traitCollection: traitCollection
    )
    textView.selectedTextRange = nil
    emitSelectionImmediately(range: NSRange(location: 0, length: 0))
  }

  private func emitSelectionImmediately(range: NSRange) {
    pendingSelectionDispatch?.cancel()
    pendingSelectionDispatch = nil
    let selected = safeSliceUtf16(textView.text ?? "", range: range)
    let hasSelection = !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    if hasSelection == lastEmittedHasSelection && NSEqualRanges(range, lastEmittedRange) {
      return
    }
    lastEmittedRange = range
    lastEmittedHasSelection = hasSelection
    onSelectionChange([
      "start": range.location == NSNotFound ? 0 : range.location,
      "end": range.location == NSNotFound ? 0 : range.location + range.length,
      "selectedText": selected,
      "hasSelection": hasSelection,
    ])
  }

  public func textViewDidChangeSelection(_ textView: UITextView) {
    let range = textView.selectedRange
    pendingSelectionDispatch?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.emitSelectionImmediately(range: range)
    }
    pendingSelectionDispatch = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.032, execute: work)
  }

  @available(iOS 16.0, *)
  public func textView(
    _ textView: UITextView,
    editMenuForTextIn range: NSRange,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    guard range.length > 0, !menuActions.isEmpty else {
      return UIMenu(children: suggestedActions)
    }
    var children: [UIMenuElement] = []
    for item in menuActions {
      let actionId = item.id
      let capturedRange = range
      let action = UIAction(title: item.title) { [weak self] _ in
        guard let self = self else { return }
        let liveRange = self.textView.selectedRange
        let effectiveRange = liveRange.length > 0 ? liveRange : capturedRange
        let selected = safeSliceUtf16(self.textView.text ?? "", range: effectiveRange)
        if !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          self.onMenuAction([
            "actionId": actionId,
            "selectedText": selected,
            "start": effectiveRange.location == NSNotFound ? 0 : effectiveRange.location,
            "end": effectiveRange.location == NSNotFound ? 0 : effectiveRange.location + effectiveRange.length,
          ])
        }
        DispatchQueue.main.async {
          self.textView.selectedTextRange = nil
          self.emitSelectionImmediately(range: NSRange(location: 0, length: 0))
        }
      }
      children.append(action)
    }
    children.append(contentsOf: suggestedActions)
    return UIMenu(children: children)
  }

  public func textView(
    _ textView: UITextView,
    shouldInteractWith URL: URL,
    in characterRange: NSRange,
    interaction: UITextItemInteraction
  ) -> Bool {
    if interaction == .invokeDefaultAction {
      onLinkPress(["url": URL.absoluteString])
    }
    return false
  }
}

// MARK: - In-Place Stream Selectable Text View (Phase 2 iOS)

public final class TideHandInlineSelectableTextModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandInlineSelectableText")

    View(TideHandInlineSelectableTextView.self) {
      Prop("segments") { (view: TideHandInlineSelectableTextView, segments: [[String: Any]]?) in
        view.updateSegments(segments)
      }

      Prop("themePalette") { (view: TideHandInlineSelectableTextView, palette: [String: Any]?) in
        view.updateThemePalette(palette)
      }

      Prop("baseFontSize") { (view: TideHandInlineSelectableTextView, size: Double?) in
        view.updateBaseFontSize(CGFloat(size ?? 15.0))
      }

      Prop("lineHeight") { (view: TideHandInlineSelectableTextView, lh: Double?) in
        view.updateLineHeight(lh.map { CGFloat($0) })
      }

      Prop("selectable") { (view: TideHandInlineSelectableTextView, enabled: Bool?) in
        view.updateSelectable(enabled ?? true)
      }

      Prop("menuActions") { (view: TideHandInlineSelectableTextView, actions: [[String: Any]]?) in
        view.updateMenuActions(actions)
      }

      Events("onContentHeightChange", "onMenuAction", "onLinkPress")
    }
  }
}

private final class WeakDisplayLinkProxy: NSObject {
  weak var target: TideHandInlineSelectableTextView?

  init(target: TideHandInlineSelectableTextView) {
    self.target = target
  }

  @objc func tick(_ link: CADisplayLink) {
    guard let target = target else {
      link.invalidate()
      return
    }
    target.edgeAutoScrollTick()
  }
}

private func isTouchInsideEditMenuOrSelectionChrome(_ touch: UITouch) -> Bool {
  var cursor = touch.view
  while let view = cursor {
    let name = NSStringFromClass(type(of: view))
    if name.contains("EditMenu") ||
      name.contains("CalloutBar") ||
      name.contains("ContextMenu") ||
      name.contains("SelectionGrabber") ||
      name.contains("TextSelection") {
      return true
    }
    cursor = view.superview
  }
  return false
}

public final class TideHandInlineSelectableTextView: ExpoView, UITextViewDelegate, UIGestureRecognizerDelegate {
  let onContentHeightChange = EventDispatcher()
  let onMenuAction = EventDispatcher()
  let onLinkPress = EventDispatcher()

  private let textView = TideHandReadOnlyTextView()
  private var segments: [SelectableSegmentInput] = []
  private var paletteDict: [String: Any]?
  private var palette = SelectableThemePalette.from(dict: nil)
  private var baseFontSize: CGFloat = 15.0
  private var lineHeightOverride: CGFloat?
  private var menuActions: [SelectableMenuActionInput] = []
  private var lastContentSignature: String = ""
  private var lastPlainText: String = ""
  private var lastMeasuredWidth: CGFloat = 0
  private var lastReportedHeight: CGFloat = 0
  private var suppressSelectionSync = false

  private var outsideTapRecognizer: UITapGestureRecognizer?
  private var touchObserver: UILongPressGestureRecognizer?
  private var displayLink: CADisplayLink?
  private var edgeDragActive = false
  private var lastTouchInWindow: CGPoint = .zero
  private weak var activeScrollView: UIScrollView?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    clipsToBounds = false

    textView.backgroundColor = .clear
    textView.isEditable = false
    textView.isSelectable = true
    textView.isScrollEnabled = false
    textView.bounces = false
    textView.dataDetectorTypes = []
    textView.textContainerInset = .zero
    textView.textContainer.lineFragmentPadding = 0
    textView.delegate = self
    addSubview(textView)

    let tap = UITapGestureRecognizer(target: self, action: #selector(handleOutsideTap(_:)))
    tap.cancelsTouchesInView = false
    tap.delegate = self
    outsideTapRecognizer = tap

    let observer = UILongPressGestureRecognizer(target: self, action: #selector(handleTouchObserver(_:)))
    observer.minimumPressDuration = 0
    observer.allowableMovement = CGFloat.greatestFiniteMagnitude
    observer.cancelsTouchesInView = false
    observer.delaysTouchesBegan = false
    observer.delaysTouchesEnded = false
    observer.delegate = self
    touchObserver = observer
    textView.addGestureRecognizer(observer)
  }

  deinit {
    stopEdgeAutoScroll()
    outsideTapRecognizer?.view?.removeGestureRecognizer(outsideTapRecognizer!)
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    syncOutsideTapRecognizer()
    if window == nil {
      stopEdgeAutoScroll()
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    if textView.frame != bounds {
      textView.frame = bounds
    }
    reportMeasuredHeightIfNeeded()
  }

  public override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if previousTraitCollection?.preferredContentSizeCategory != traitCollection.preferredContentSizeCategory {
      applyAttributedTextIfNeeded()
    }
  }

  func updateSegments(_ raw: [[String: Any]]?) {
    segments = parseSelectableSegments(raw)
    applyAttributedTextIfNeeded()
  }

  func updateThemePalette(_ raw: [String: Any]?) {
    paletteDict = raw
    palette = SelectableThemePalette.from(dict: raw)
    textView.tintColor = palette.selectionTint
    textView.linkTextAttributes = [
      .foregroundColor: palette.text,
      .underlineStyle: NSUnderlineStyle.single.rawValue,
      .underlineColor: palette.quoteBorder,
    ]
    applyAttributedTextIfNeeded()
  }

  func updateBaseFontSize(_ size: CGFloat) {
    baseFontSize = max(11, min(32, size))
    applyAttributedTextIfNeeded()
  }

  func updateLineHeight(_ lh: CGFloat?) {
    lineHeightOverride = lh
    applyAttributedTextIfNeeded()
  }

  func updateSelectable(_ enabled: Bool) {
    if textView.isSelectable != enabled {
      textView.isSelectable = enabled
      if !enabled {
        textView.selectedTextRange = nil
        syncOutsideTapRecognizer()
        stopEdgeAutoScroll()
      }
    }
  }

  func updateMenuActions(_ raw: [[String: Any]]?) {
    menuActions = parseMenuActions(raw)
  }

  private func hasActiveSelection() -> Bool {
    guard textView.isSelectable else { return false }
    let r = textView.selectedRange
    let len = ((textView.text ?? "") as NSString).length
    return r.location != NSNotFound && r.length > 0 && NSMaxRange(r) <= len
  }

  private func applyAttributedTextIfNeeded() {
    let signature = buildContentSignature(
      segments: segments,
      paletteDict: paletteDict,
      baseFontSize: baseFontSize,
      lineHeightOverride: lineHeightOverride,
      traitCollection: traitCollection
    )
    if signature == lastContentSignature {
      return
    }
    lastContentSignature = signature
    let savedRange = hasActiveSelection() ? textView.selectedRange : nil
    suppressSelectionSync = true
    let built = buildSelectableAttributedString(
      segments: segments,
      palette: palette,
      baseFontSize: baseFontSize,
      lineHeightOverride: lineHeightOverride,
      traitCollection: traitCollection
    )
    let samePlainText = built.string == lastPlainText
    lastPlainText = built.string
    textView.attributedText = built
    if samePlainText, let saved = savedRange, NSMaxRange(saved) <= built.length {
      textView.selectedRange = saved
    } else {
      textView.selectedTextRange = nil
    }
    suppressSelectionSync = false
    syncOutsideTapRecognizer()
    lastMeasuredWidth = 0
    reportMeasuredHeightIfNeeded()
  }

  private func reportMeasuredHeightIfNeeded() {
    let width = bounds.width
    guard width > 1 else { return }
    if abs(width - lastMeasuredWidth) < 0.5 && lastReportedHeight > 0 {
      return
    }
    lastMeasuredWidth = width
    let fitted = textView.sizeThatFits(CGSize(width: width, height: CGFloat.greatestFiniteMagnitude))
    let height = ceil(max(1, fitted.height))
    if abs(height - lastReportedHeight) >= 0.5 {
      lastReportedHeight = height
      onContentHeightChange(["height": height])
    }
  }

  private func syncOutsideTapRecognizer() {
    guard let tap = outsideTapRecognizer else { return }
    let targetWindow = hasActiveSelection() ? self.window : nil
    if tap.view === targetWindow { return }
    tap.view?.removeGestureRecognizer(tap)
    targetWindow?.addGestureRecognizer(tap)
  }

  public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if gestureRecognizer === outsideTapRecognizer {
      guard touch.window === self.window, hasActiveSelection() else {
        return false
      }
      if let hitView = touch.view, hitView.isDescendant(of: self) {
        return false
      }
      if bounds.contains(touch.location(in: self)) {
        return false
      }
      if isTouchInsideEditMenuOrSelectionChrome(touch) {
        return false
      }
    }
    return true
  }

  @objc private func handleOutsideTap(_ gesture: UITapGestureRecognizer) {
    guard hasActiveSelection() else {
      syncOutsideTapRecognizer()
      return
    }
    let pt = gesture.location(in: self)
    if !bounds.contains(pt) {
      // Defer clearing past the current run-loop turn so any in-flight UIEditMenuInteraction
      // UIAction or system Copy reads the live selectedRange before selection clears.
      DispatchQueue.main.async { [weak self] in
        guard let self = self, self.hasActiveSelection() else { return }
        self.textView.selectedTextRange = nil
        self.syncOutsideTapRecognizer()
        self.stopEdgeAutoScroll()
      }
    }
  }

  private func findEnclosingScrollView() -> UIScrollView? {
    var cursor = superview
    while let view = cursor {
      if let scroll = view as? UIScrollView, scroll.isScrollEnabled {
        return scroll
      }
      cursor = view.superview
    }
    return nil
  }

  @objc private func handleTouchObserver(_ gesture: UILongPressGestureRecognizer) {
    switch gesture.state {
    case .began:
      if hasActiveSelection(), let win = window {
        lastTouchInWindow = gesture.location(in: win)
        edgeDragActive = true
        activeScrollView = findEnclosingScrollView()
        startEdgeAutoScroll()
      }
    case .changed:
      if edgeDragActive, let win = window {
        lastTouchInWindow = gesture.location(in: win)
      }
    case .ended, .cancelled, .failed:
      edgeDragActive = false
      stopEdgeAutoScroll()
    default:
      break
    }
  }

  private func startEdgeAutoScroll() {
    guard displayLink == nil else { return }
    let proxy = WeakDisplayLinkProxy(target: self)
    let link = CADisplayLink(target: proxy, selector: #selector(WeakDisplayLinkProxy.tick(_:)))
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  private func stopEdgeAutoScroll() {
    displayLink?.invalidate()
    displayLink = nil
    activeScrollView = nil
    edgeDragActive = false
  }

  fileprivate func edgeAutoScrollTick() {
    guard edgeDragActive, hasActiveSelection(), let scroll = activeScrollView, let win = window else {
      stopEdgeAutoScroll()
      return
    }
    let scrollFrame = scroll.convert(scroll.bounds, to: win)
    let edgeZone: CGFloat = 64.0
    var deltaY: CGFloat = 0
    if lastTouchInWindow.y < scrollFrame.minY + edgeZone {
      let ratio = max(0, min(1, (scrollFrame.minY + edgeZone - lastTouchInWindow.y) / edgeZone))
      deltaY = -ratio * 10.0
    } else if lastTouchInWindow.y > scrollFrame.maxY - edgeZone {
      let ratio = max(0, min(1, (lastTouchInWindow.y - (scrollFrame.maxY - edgeZone)) / edgeZone))
      deltaY = ratio * 10.0
    }
    guard abs(deltaY) > 0.25 else { return }
    let minY = -scroll.adjustedContentInset.top
    let maxY = max(minY, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
    let nextY = max(minY, min(maxY, scroll.contentOffset.y + deltaY))
    if abs(nextY - scroll.contentOffset.y) > 0.25 {
      scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: nextY), animated: false)
    }
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    return true
  }

  public func textViewDidChangeSelection(_ textView: UITextView) {
    if suppressSelectionSync { return }
    syncOutsideTapRecognizer()
    if !hasActiveSelection() {
      stopEdgeAutoScroll()
    }
  }

  @available(iOS 16.0, *)
  public func textView(
    _ textView: UITextView,
    editMenuForTextIn range: NSRange,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    guard range.length > 0, !menuActions.isEmpty else {
      return UIMenu(children: suggestedActions)
    }
    var children: [UIMenuElement] = []
    for item in menuActions {
      let actionId = item.id
      let capturedRange = range
      let action = UIAction(title: item.title) { [weak self] _ in
        guard let self = self else { return }
        let liveRange = self.textView.selectedRange
        let effectiveRange = liveRange.length > 0 ? liveRange : capturedRange
        let selected = safeSliceUtf16(self.textView.text ?? "", range: effectiveRange)
        if !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          self.onMenuAction([
            "actionId": actionId,
            "selectedText": selected,
            "start": effectiveRange.location == NSNotFound ? 0 : effectiveRange.location,
            "end": effectiveRange.location == NSNotFound ? 0 : effectiveRange.location + effectiveRange.length,
          ])
        }
        DispatchQueue.main.async {
          self.textView.selectedTextRange = nil
          self.syncOutsideTapRecognizer()
          self.stopEdgeAutoScroll()
        }
      }
      children.append(action)
    }
    children.append(contentsOf: suggestedActions)
    return UIMenu(children: children)
  }

  public func textView(
    _ textView: UITextView,
    shouldInteractWith URL: URL,
    in characterRange: NSRange,
    interaction: UITextItemInteraction
  ) -> Bool {
    if interaction == .invokeDefaultAction {
      onLinkPress(["url": URL.absoluteString])
    }
    return false
  }
}
