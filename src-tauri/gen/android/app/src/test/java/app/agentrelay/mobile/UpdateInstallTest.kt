package app.agentrelay.mobile

import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit.SECONDS
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UpdateInstallTest {
    private val results = mutableListOf<String?>()
    private val runImmediately: (Runnable) -> Boolean = { it.run(); true }

    @Test fun installerFailureWinsEvenIfTheMainThreadRunsImmediately() {
        launchUpdateAndPublish(UpdateInstallDestination.Installer, runImmediately, {
            error("系统安装器不可用")
        }, results::add)

        assertEquals(listOf("系统安装器不可用"), results)
    }

    @Test fun permissionSettingsFailureIsReportedByTheMainThreadTask() {
        launchUpdateAndPublish(UpdateInstallDestination.PermissionSettings, runImmediately, {
            error("安装授权页不可用")
        }, results::add)

        assertEquals(listOf("安装授权页不可用"), results)
    }

    @Test fun installerPublishesOnTheMainThreadAfterLaunchAndReturnsTheResult() {
        val mainQueue = ArrayBlockingQueue<Runnable>(1)
        val steps = mutableListOf<String>()
        val command = FutureTask {
            launchUpdateAndPublish(UpdateInstallDestination.Installer, mainQueue::offer, {
                steps.add("launch")
            }) { error ->
                assertNull(error)
                steps.add("publish")
                steps.toList()
            }
        }
        Thread(command).apply { isDaemon = true; start() }
        val launchTask = checkNotNull(mainQueue.poll(5, SECONDS))
        assertEquals(emptyList<String>(), steps)
        launchTask.run()

        assertEquals(listOf("launch", "publish"), command.get(5, SECONDS))
    }

    @Test fun permissionSettingsPublishesRetryGuidance() {
        launchUpdateAndPublish(UpdateInstallDestination.PermissionSettings, runImmediately, {}, results::add)

        assertEquals(listOf("允许 Relay 安装应用后，返回并再次点击安装"), results)
    }

    @Test fun rejectedPostCompletesWithoutLaunchingAnActivity() {
        launchUpdateAndPublish(UpdateInstallDestination.Installer, { false }, {
            throw AssertionError("投递失败后不应启动 Activity")
        }, results::add)

        assertEquals(listOf("无法打开更新安装页面"), results)
    }
}
