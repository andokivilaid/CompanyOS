#import <CoreText/CoreText.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// Roobert's ligatures draw `(5)` as a circled 5, `<<` and `<-` as an arrow, and
// join `tt` and `ff`: the screen shows other characters than the text holds. The
// web app turns them off (`font-variant-ligatures: none`). React Native ignores
// `fontVariant: ['no-common-ligatures']` on iOS, so the font itself is made
// without them: every Roobert `UIFont`, in labels, text views and text inputs.
// Android does it in `lib/ui/literal-text.tsx`.

static NSDictionary *Setting(NSString *tag) {
  return @{
    (id)kCTFontOpenTypeFeatureTag : tag,
    (id)kCTFontOpenTypeFeatureValue : @0,
  };
}

@implementation UIFont (KortixLiteralFont)

+ (void)load {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    // On the metaclass: these are class methods.
    Class meta = object_getClass(UIFont.class);
    SEL pairs[][2] = {
        {@selector(fontWithName:size:), @selector(kortix_fontWithName:size:)},
        {@selector(fontWithDescriptor:size:), @selector(kortix_fontWithDescriptor:size:)},
    };
    for (int i = 0; i < 2; i++) {
      Method original = class_getInstanceMethod(meta, pairs[i][0]);
      Method replacement = class_getInstanceMethod(meta, pairs[i][1]);
      if (original && replacement) method_exchangeImplementations(original, replacement);
    }
  });
}

/// `font` without ligatures when it is Roobert; its other features (tabular figures) stay.
+ (UIFont *)kortix_literal:(UIFont *)font {
  if (![font.fontName hasPrefix:@"Roobert"]) return font;
  static NSArray<NSDictionary *> *off;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    off = @[ Setting(@"liga"), Setting(@"clig"), Setting(@"calt") ];
  });
  NSArray *features = [font.fontDescriptor objectForKey:UIFontDescriptorFeatureSettingsAttribute] ?: @[];
  if ([features containsObject:off[0]]) return font;
  UIFontDescriptor *descriptor = [font.fontDescriptor fontDescriptorByAddingAttributes:@{
    UIFontDescriptorFeatureSettingsAttribute : [features arrayByAddingObjectsFromArray:off],
  }];
  // The exchanged selector: this calls UIKit's own implementation.
  return [self kortix_fontWithDescriptor:descriptor size:font.pointSize] ?: font;
}

+ (UIFont *)kortix_fontWithName:(NSString *)name size:(CGFloat)size {
  return [self kortix_literal:[self kortix_fontWithName:name size:size]];
}

+ (UIFont *)kortix_fontWithDescriptor:(UIFontDescriptor *)descriptor size:(CGFloat)size {
  return [self kortix_literal:[self kortix_fontWithDescriptor:descriptor size:size]];
}

@end
