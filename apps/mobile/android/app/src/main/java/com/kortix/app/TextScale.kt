package com.kortix.app

import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources

/**
 * The type scale is drawn for a 393pt-wide iPhone. Most Android phones are 360dp wide, so the
 * same sizes read about 9% larger and rows run out of room. Every text in the app (React Native
 * reads `fontScale` from these resources) is drawn at 94% of its size, on top of the size the
 * person chose in Android's own settings.
 */
object TextScale {
  private const val FACTOR = 0.94f

  fun wrap(base: Context): Context {
    val override = Configuration()
    override.fontScale = base.resources.configuration.fontScale * FACTOR
    return base.createConfigurationContext(override)
  }

  /**
   * [wrap] fixes the size at launch. Call this from `onConfigurationChanged`, before `super`, so a
   * text size changed in Android's settings shows without a restart. Android puts the launch value
   * back on every configuration change (dark mode too), so it runs on each one.
   */
  @Suppress("DEPRECATION") // The one call that changes the resources React Native already holds.
  fun follow(context: Context) {
    val fontScale = Resources.getSystem().configuration.fontScale * FACTOR
    val resources = context.resources
    if (resources.configuration.fontScale == fontScale) return
    val config = Configuration(resources.configuration)
    config.fontScale = fontScale
    resources.updateConfiguration(config, null)
  }
}
