package com.kortix.dither

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class KortixDitherFieldModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("KortixDitherField")

    View(KortixDitherFieldView::class) {
      Prop("ink") { view: KortixDitherFieldView, ink: Int -> view.ink = ink }
      Prop("band") { view: KortixDitherFieldView, band: Float -> view.bandDp = band }
      Prop("still") { view: KortixDitherFieldView, still: Boolean -> view.still = still }

      OnViewDidUpdateProps { view -> view.restart() }
    }
  }
}
