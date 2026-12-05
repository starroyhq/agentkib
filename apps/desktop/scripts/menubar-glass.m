#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <stdint.h>

static char kAgentKibGlassViewKey;

/**
 * Validates that viewHandle matches the root contentView of a live NSWindow in NSApp.windows
 * whose windowNumber matches expectedWindowNumber, without ever dereferencing an untrusted pointer
 * or descending into Chromium's internal subview hierarchy.
 */
static NSView * _Nullable agentkib_validate_content_view(
  uintptr_t viewHandle,
  int64_t expectedWindowNumber
) {
  if (viewHandle == 0 || expectedWindowNumber <= 0) return nil;
  NSApplication *app = NSApp;
  if (!app) return nil;
  for (NSWindow *window in app.windows) {
    if ((int64_t)window.windowNumber != expectedWindowNumber) continue;
    NSView *contentView = window.contentView;
    if (contentView && (uintptr_t)(__bridge void *)contentView == viewHandle) {
      return contentView;
    }
  }
  return nil;
}

static void agentkib_configure_glass(NSView *glass, double cornerRadius, int style) {
  CGFloat radius = (cornerRadius > 0.0) ? (CGFloat)cornerRadius : 0.0;
  if ([glass respondsToSelector:@selector(setCornerRadius:)]) {
    [glass setValue:@(radius) forKey:@"cornerRadius"];
  }
  NSInteger resolvedStyle = (style == 1) ? 1 : 0;
  if ([glass respondsToSelector:@selector(setStyle:)]) {
    [glass setValue:@(resolvedStyle) forKey:@"style"];
  }
}

/**
 * Inserts a native macOS 26+ NSGlassEffectView below the popover web view on the window's root
 * contentView. Looked up strictly at runtime so the binary compiles against older SDKs with 13.3
 * minimum deployment target.
 * Returns 1 when attached/updated, 0 when unsupported, off-main-thread, or given an invalid handle.
 */
int agentkib_menubar_glass_attach(
  uintptr_t viewHandle,
  int64_t expectedWindowNumber,
  double cornerRadius,
  int style
) {
  @autoreleasepool {
    if (![NSThread isMainThread]) return 0;
    @try {
      NSView *hostView = agentkib_validate_content_view(viewHandle, expectedWindowNumber);
      if (!hostView) return 0;

      Class glassClass = NSClassFromString(@"NSGlassEffectView");
      if (!glassClass || ![glassClass isSubclassOfClass:[NSView class]]) return 0;

      NSView *existing = objc_getAssociatedObject(hostView, &kAgentKibGlassViewKey);
      if (existing && [existing isKindOfClass:glassClass]) {
        existing.frame = hostView.bounds;
        if (existing.superview != hostView) {
          [existing removeFromSuperview];
          [hostView addSubview:existing positioned:NSWindowBelow relativeTo:nil];
        }
        agentkib_configure_glass(existing, cornerRadius, style);
        [hostView.window invalidateShadow];
        return 1;
      }

      NSView *glass = [[glassClass alloc] initWithFrame:hostView.bounds];
      if (!glass) return 0;
      glass.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      glass.wantsLayer = YES;
      agentkib_configure_glass(glass, cornerRadius, style);

      [hostView addSubview:glass positioned:NSWindowBelow relativeTo:nil];
      objc_setAssociatedObject(
        hostView,
        &kAgentKibGlassViewKey,
        glass,
        OBJC_ASSOCIATION_RETAIN_NONATOMIC
      );
      [hostView.window invalidateShadow];
      return 1;
    } @catch (NSException *exception) {
      return 0;
    }
  }
}

/**
 * Removes the previously attached NSGlassEffectView from the popover window's root contentView.
 * Returns 1 when a glass view was removed, 0 otherwise. Does nothing for invalid handles.
 */
int agentkib_menubar_glass_detach(uintptr_t viewHandle, int64_t expectedWindowNumber) {
  @autoreleasepool {
    if (![NSThread isMainThread]) return 0;
    @try {
      NSView *hostView = agentkib_validate_content_view(viewHandle, expectedWindowNumber);
      if (!hostView) return 0;

      NSView *glass = objc_getAssociatedObject(hostView, &kAgentKibGlassViewKey);
      if (!glass) return 0;
      objc_setAssociatedObject(
        hostView,
        &kAgentKibGlassViewKey,
        nil,
        OBJC_ASSOCIATION_RETAIN_NONATOMIC
      );
      if ([glass isKindOfClass:[NSView class]] && glass.superview) {
        [glass removeFromSuperview];
      }
      [hostView.window invalidateShadow];
      return 1;
    } @catch (NSException *exception) {
      return 0;
    }
  }
}
