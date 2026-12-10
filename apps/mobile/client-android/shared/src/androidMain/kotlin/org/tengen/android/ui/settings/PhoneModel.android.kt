package org.tengen.android.ui.settings

import android.os.Build
import org.tengen.android.core.DeviceName

actual fun phoneModel(): String = DeviceName.pick(null, Build.MANUFACTURER, Build.MODEL)
