use framework "Foundation"
use scripting additions

on run argv
    if (count of argv) is not 1 then error "Expected one backup directory"
    set sourceURL to current application's NSURL's fileURLWithPath:(item 1 of argv)
    set {didTrash, resultingURL, theError} to current application's NSFileManager's defaultManager()'s trashItemAtURL:sourceURL resultingItemURL:(reference) |error|:(reference)
    if didTrash as boolean is false then
        if theError is not missing value then error (theError's localizedDescription() as text)
        error "System Trash refused the backup"
    end if
    if resultingURL is missing value then error "Trash location was not returned; inspect system Trash before retrying"
    return resultingURL's |path|() as text
end run
