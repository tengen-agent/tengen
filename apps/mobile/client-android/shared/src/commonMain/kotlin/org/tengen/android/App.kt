package org.tengen.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.tooling.preview.Preview
import org.tengen.android.app.AppContainer
import org.tengen.android.domain.work.IncomingShare
import org.tengen.android.domain.work.LaunchTarget
import org.tengen.android.ui.LocalAppContainer
import org.tengen.android.ui.RootApp

@Composable
@Preview
fun App(
    container: AppContainer = remember { AppContainer.createDefault() },
    pairingInvite: String? = null,
    onPairingInviteHandled: () -> Unit = {},
    incomingShare: IncomingShare? = null,
    onShareHandled: () -> Unit = {},
    openSession: String? = null,
    onOpenSessionHandled: () -> Unit = {},
    launchTarget: LaunchTarget? = null,
    onLaunchTargetHandled: () -> Unit = {},
) {
    CompositionLocalProvider(LocalAppContainer provides container) {
        RootApp(
            container = container,
            pairingInvite = pairingInvite,
            onPairingInviteHandled = onPairingInviteHandled,
            incomingShare = incomingShare,
            onShareHandled = onShareHandled,
            openSession = openSession,
            onOpenSessionHandled = onOpenSessionHandled,
            launchTarget = launchTarget,
            onLaunchTargetHandled = onLaunchTargetHandled,
        )
    }
}
