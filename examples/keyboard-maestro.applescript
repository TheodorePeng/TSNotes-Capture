-- Paste into a Keyboard Maestro Execute AppleScript action.
-- Use "status" to check readiness without creating a note.
set captureAction to "captureScreenshot"
set pauseMode to "auto"
-- Optional. Set to a specific video ID or URL fragment, such as "BV1cS4y1A7p2".
set expectedVideoFragment to ""

if captureAction is not in {"status", "insertTimestamp", "captureScreenshot", "newBulletWithTimestamp", "newBulletWithScreenshot", "togglePlayback"} then error "Unsupported Capture action"
if pauseMode is not in {"auto", "always", "never"} then error "Unsupported pause mode"

tell application "System Events"
	set browserName to name of first application process whose frontmost is true
end tell
set supportedBrowsers to {"Google Chrome", "Chromium", "Microsoft Edge", "Arc", "Tabbit", "Ego", "ego lite"}
if browserName is not in supportedBrowsers then error "Bring the Chromium video tab to the front first."

set requestId to do shell script "/usr/bin/uuidgen"
set receiptKey to "__tsnotesCaptureReceipt_" & requestId
set dispatchBody to "const id='" & requestId & "', key='" & receiptKey & "'; window[key]='pending'; const receive=e=>{if(e.detail?.requestId!==id)return; window[key]=String(e.detail.code || (e.detail.ok?'saved':'command_failed')); window.removeEventListener('TSNotesCapture.ExternalCommandResult.v1', receive);}; window.addEventListener('TSNotesCapture.ExternalCommandResult.v1',receive); setTimeout(()=>{window.removeEventListener('TSNotesCapture.ExternalCommandResult.v1',receive);delete window[key];},10000); window.dispatchEvent(new CustomEvent('TSNotesCapture.ExternalCommand.v1',{detail:{action:'" & captureAction & "',payload:{pause:'" & pauseMode & "',expectedUrl:location.href},requestId:id}})); return 'sent';"
set readScript to "(() => {const key='" & receiptKey & "', status=window[key]; if(status && status!=='pending')delete window[key]; return status || 'missing';})()"

using terms from application "Google Chrome"
	tell application browserName
		if not (exists front window) then error "No active browser window."
		tell active tab of front window
			set intendedUrlLiteral to execute javascript "JSON.stringify(location.href)"
			if expectedVideoFragment is not "" and intendedUrlLiteral does not contain expectedVideoFragment then error "The active video does not match the requested target."
			set dispatchScript to "(() => { if(location.href !== " & intendedUrlLiteral & ") return 'target_changed'; " & dispatchBody & "})()"
			set dispatchStatus to execute javascript dispatchScript
			if dispatchStatus is not "sent" then error "The active page changed before dispatch."
			repeat 20 times
				set resultCode to execute javascript readScript
				if resultCode is "ready" or resultCode is "saved" or resultCode is "completed" then return resultCode
				if resultCode is not "pending" then error "Capture returned " & resultCode
				delay 0.2
			end repeat
		end tell
	end tell
end using terms from
error "Capture returned no receipt. Check the current video and the Capture side panel before retrying."
