package com.hawkeynl.jarvis.ui

import com.hawkeynl.jarvis.security.ApprovalBusyException
import com.hawkeynl.jarvis.security.ApprovalOutcomeUnknownException
import com.hawkeynl.jarvis.security.SigningCancelledException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A failed or unconfirmed revoke of this device never erases it silently. */
class UnlinkOutcomeTest {
    private val signedIn = JarvisUiState(authenticated = true)

    @Test fun aRefusalOnlyOffersErasingAndKeepsTheSession() {
        val shown = afterFailedUnlink(signedIn, IllegalStateException("Core refused‮ this change.\n"))
        assertEquals("Core refused this change.", shown.localEraseOffer)
        assertTrue(shown.authenticated)
        assertNull(shown.error)
        val long = afterFailedUnlink(signedIn, IllegalStateException("x".repeat(500)))
        assertTrue(long.localEraseOffer!!.length <= 160)
    }

    @Test fun aRevokeThatIsDoneOrUnknownIsNeverCalledNotRevoked() {
        val running = CoreData(revoking = "id")
        assertEquals(CoreData(loadedAt = running.loadedAt), afterRevoke(running, null, null))
        val warned = afterRevoke(running, "one trade may still open", null)
        assertEquals("Device revoked. Warning: one trade may still open", warned.revokeNotice)
        assertNull(warned.revokeError)
        val unknown = afterRevoke(running, null, ApprovalOutcomeUnknownException())
        assertTrue(unknown.revokeNotice!!.startsWith("The Home Node did not confirm it, so the outcome is unknown."))
        assertNull(unknown.revokeError)
        val unlink = afterFailedUnlink(signedIn, ApprovalOutcomeUnknownException())
        assertTrue(unlink.authenticated && unlink.localEraseOffer!!.contains("outcome is unknown"))
        val refused = afterRevoke(running, null, IllegalStateException("Core refused this change."))
        assertEquals("Not revoked: Core refused this change.", refused.revokeError)
        assertNull(refused.revokeNotice)
        for (shown in listOf(warned, unknown, refused)) assertNull(shown.revoking)
    }

    @Test fun aCancelledOrBusyPromptOffersNothing() {
        for (failure in listOf(ApprovalBusyException(), SigningCancelledException())) {
            val shown = afterFailedUnlink(signedIn, failure)
            assertNull(shown.localEraseOffer)
            assertEquals(failure.message, shown.error)
            assertTrue(shown.authenticated)
        }
    }
}
