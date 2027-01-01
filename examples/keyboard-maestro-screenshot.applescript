-- Paste at the start of the existing Execute AppleScript action.
-- Tabbit and Ego use the local TSNotes Capture service.
-- For other apps, execution continues into the original script below.
tell application "System Events"
    set captureBrowserId to bundle identifier of first application process whose frontmost is true
end tell

if captureBrowserId is in {"com.tabbit-ai.Tabbit", "com.citrolabs.ego.lite"} then
    set kmCapture to (POSIX path of (path to application support from user domain)) & "TSNotes Capture/km-capture"
    set captureReceipt to do shell script ((quoted form of kmCapture) & " captureScreenshot")
    return captureReceipt
end if
