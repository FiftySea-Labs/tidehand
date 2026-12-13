import ExpoModulesCore
import UIKit

public final class TideHandGlassModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandGlass")

    View(TideHandGlassView.self) {
      Prop("glassStyle") { (view: TideHandGlassView, style: String?) in
        view.setGlassStyle(style ?? "regular")
      }

      Prop("interactive") { (view: TideHandGlassView, interactive: Bool?) in
        view.setInteractive(interactive ?? true)
      }

      Prop("tintColor") { (view: TideHandGlassView, color: UIColor?) in
        view.setTintColor(color)
      }

      Prop("cornerRadius") { (view: TideHandGlassView, radius: Double?) in
        view.setCornerRadius(CGFloat(radius ?? 24.0))
      }

      Prop("colorScheme") { (view: TideHandGlassView, scheme: String?) in
        view.setColorScheme(scheme ?? "light")
      }

      Prop("elevated") { (view: TideHandGlassView, elevated: Bool?) in
        view.setElevated(elevated ?? true)
      }
    }
  }
}

public final class TideHandGlassView: ExpoView {
  private let effectView = UIVisualEffectView(effect: nil)
  private var glassStyle: String = "regular"
  private var interactive: Bool = true
  private var glassTintColor: UIColor?
  private var cornerRadiusValue: CGFloat = 24.0
  private var colorScheme: String = "light"
  private var elevated: Bool = true
  private var lastShadowBounds: CGRect = .zero
  private var lastShadowRadius: CGFloat = -1

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    clipsToBounds = false

    effectView.isUserInteractionEnabled = false
    effectView.clipsToBounds = true
    effectView.layer.cornerCurve = .continuous
    effectView.layer.cornerRadius = cornerRadiusValue
    addSubview(effectView)
    applyEffect()
    applyShadowAppearance()

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleReduceTransparencyChanged),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    effectView.frame = bounds
    effectView.layer.cornerRadius = cornerRadiusValue
    sendSubviewToBack(effectView)
    updateShadowPathIfNeeded()
  }

  func setGlassStyle(_ style: String) {
    guard glassStyle != style else { return }
    glassStyle = style
    applyEffect()
  }

  func setInteractive(_ value: Bool) {
    guard interactive != value else { return }
    interactive = value
    applyEffect()
  }

  func setTintColor(_ color: UIColor?) {
    // Guard against redundant prop reconciliation so scroll/re-render never rebuilds UIGlassEffect.
    if glassTintColor === color { return }
    if let lhs = glassTintColor, let rhs = color, lhs.isEqual(rhs) { return }
    glassTintColor = color
    applyEffect()
  }

  func setCornerRadius(_ radius: CGFloat) {
    guard cornerRadiusValue != radius else { return }
    cornerRadiusValue = radius
    effectView.layer.cornerRadius = radius
    updateShadowPathIfNeeded()
  }

  func setColorScheme(_ scheme: String) {
    guard colorScheme != scheme else { return }
    colorScheme = scheme
    applyEffect()
    applyShadowAppearance()
  }

  func setElevated(_ value: Bool) {
    guard elevated != value else { return }
    elevated = value
    applyShadowAppearance()
    updateShadowPathIfNeeded()
  }

  @objc private func handleReduceTransparencyChanged() {
    applyEffect()
  }

  private func applyShadowAppearance() {
    if !elevated {
      layer.shadowOpacity = 0
      layer.shadowRadius = 0
      layer.shadowPath = nil
      return
    }
    let isDark = colorScheme == "dark"
    layer.shadowColor = (isDark ? UIColor.black : UIColor(white: 0.09, alpha: 1.0)).cgColor
    layer.shadowOffset = CGSize(width: 0, height: isDark ? 8 : 6)
    layer.shadowOpacity = isDark ? 0.34 : 0.08
    layer.shadowRadius = isDark ? 16 : 14
  }

  private func updateShadowPathIfNeeded() {
    guard elevated, bounds.width > 0, bounds.height > 0 else {
      layer.shadowPath = nil
      lastShadowBounds = .zero
      return
    }
    if lastShadowBounds == bounds && lastShadowRadius == cornerRadiusValue {
      return
    }
    lastShadowBounds = bounds
    lastShadowRadius = cornerRadiusValue
    // Explicit hardware shadowPath eliminates per-frame CoreAnimation alpha offscreen rasterization.
    let effectiveRadius = min(cornerRadiusValue, min(bounds.width, bounds.height) * 0.5)
    layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: effectiveRadius).cgPath
  }

  private func applyEffect() {
    let interfaceStyle: UIUserInterfaceStyle = colorScheme == "dark" ? .dark : .light
    effectView.overrideUserInterfaceStyle = interfaceStyle

    if UIAccessibility.isReduceTransparencyEnabled {
      effectView.effect = nil
      effectView.backgroundColor = colorScheme == "dark"
        ? UIColor(red: 28/255, green: 27/255, blue: 26/255, alpha: 0.96)
        : UIColor(red: 255/255, green: 255/255, blue: 255/255, alpha: 0.96)
      return
    }

    effectView.backgroundColor = .clear

    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      let style: UIGlassEffect.Style = glassStyle == "clear" ? .clear : .regular
      let glass = UIGlassEffect(style: style)
      glass.isInteractive = interactive
      if let tint = glassTintColor {
        glass.tintColor = tint
      }
      effectView.effect = glass
    } else {
      let blurStyle: UIBlurEffect.Style = colorScheme == "dark"
        ? .systemChromeMaterialDark
        : .systemChromeMaterialLight
      effectView.effect = UIBlurEffect(style: blurStyle)
    }
    #else
    let blurStyle: UIBlurEffect.Style = colorScheme == "dark"
      ? .systemChromeMaterialDark
      : .systemChromeMaterialLight
    effectView.effect = UIBlurEffect(style: blurStyle)
    #endif
  }
}

public final class TideHandProgressiveBlurModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandProgressiveBlur")

    View(TideHandProgressiveBlurView.self) {
      Prop("colorScheme") { (view: TideHandProgressiveBlurView, scheme: String?) in
        view.setColorScheme(scheme ?? "light")
      }
      Prop("backgroundColor") { (view: TideHandProgressiveBlurView, hex: String?) in
        view.setScrimBaseColor(hex)
      }
    }
  }
}

public final class TideHandProgressiveBlurView: ExpoView {
  private let gradientLayer = CAGradientLayer()
  private var colorScheme: String = "light"
  private var scrimColorHex: String?
  private var scrimBaseColor: UIColor?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    isUserInteractionEnabled = false

    // Use a GPU-native CAGradientLayer scrim instead of masking a UIVisualEffectView,
    // avoiding per-frame offscreen render passes over scrolling lists. Keep the safe-area
    // and floating button band opaque before fading smoothly below the controls.
    gradientLayer.locations = [0.0, 0.68, 0.86, 1.0]
    gradientLayer.startPoint = CGPoint(x: 0.5, y: 0.0)
    gradientLayer.endPoint = CGPoint(x: 0.5, y: 1.0)
    layer.addSublayer(gradientLayer)
    applyAppearance()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradientLayer.frame = bounds
    CATransaction.commit()
  }

  func setColorScheme(_ scheme: String) {
    guard colorScheme != scheme else { return }
    colorScheme = scheme
    applyAppearance()
  }

  func setScrimBaseColor(_ hex: String?) {
    guard scrimColorHex != hex else { return }
    scrimColorHex = hex
    scrimBaseColor = Self.parseHexColor(hex)
    applyAppearance()
  }

  private static func parseHexColor(_ raw: String?) -> UIColor? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    let hex = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
    var value: UInt64 = 0
    guard Scanner(string: hex).scanHexInt64(&value) else { return nil }
    if hex.count == 6 {
      let r = CGFloat((value >> 16) & 0xFF) / 255.0
      let g = CGFloat((value >> 8) & 0xFF) / 255.0
      let b = CGFloat(value & 0xFF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }
    if hex.count == 8 {
      let r = CGFloat((value >> 24) & 0xFF) / 255.0
      let g = CGFloat((value >> 16) & 0xFF) / 255.0
      let b = CGFloat((value >> 8) & 0xFF) / 255.0
      return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }
    return nil
  }

  private func applyAppearance() {
    let base: UIColor = scrimBaseColor ?? (colorScheme == "dark"
      ? UIColor(red: 28/255, green: 27/255, blue: 26/255, alpha: 1.0)
      : UIColor(red: 245/255, green: 243/255, blue: 240/255, alpha: 1.0))
    gradientLayer.colors = [
      base.withAlphaComponent(1.0).cgColor,
      base.withAlphaComponent(0.98).cgColor,
      base.withAlphaComponent(0.72).cgColor,
      base.withAlphaComponent(0.0).cgColor,
    ]
  }
}
