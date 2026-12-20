function ssh --wraps='ssh' --description 'Use Ghostty SSH integration when running in Ghostty'
    if set -q GHOSTTY_BIN_DIR
        ghostty +ssh -- $argv
    else
        command ssh $argv
    end
end
    