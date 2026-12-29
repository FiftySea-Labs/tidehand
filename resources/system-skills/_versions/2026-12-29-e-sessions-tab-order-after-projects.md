# 2026-12-29 · Sessions Entry Reordered After Projects Across Desktop & Mobile

- Repositioned the **Sessions** destination to sit immediately after **Projects** across Desktop, iPad/Android Tablet, and iPhone:
  - Desktop `ActivityRail` default order updated to **BOTs**, **Flows**, **Projects**, **Sessions**, **Schedules**, **Inbox** (`tidehand.railLayout.v3`, migrating `v1` and default `v2` layouts seamlessly while preserving user-customized rail orders and clearing legacy keys on reset).
  - iPhone `FloatingGlassTabBar` 5-tab order updated to **BOT · Flows · Projects · Sessions · Settings**, with paired cold launch landing on `/(tabs)/bots`.
  - iPad/Tablet `TabletNavigationRail` updated to place **Sessions** immediately after **Projects** (**BOT · Flows · Projects · Sessions · Schedules · Runs · Inbox · Library**).
