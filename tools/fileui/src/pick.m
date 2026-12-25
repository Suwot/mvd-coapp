#import <AppKit/AppKit.h>

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *mode = nil;
        NSString *title = nil;
        NSString *initial = nil;
        NSString *name = nil;
        for (int i = 1; i < argc; i += 2) {
            if (i + 1 >= argc) return 2;
            NSString *value = [NSString stringWithUTF8String:argv[i + 1]];
            if (!value) return 2;
            if (strcmp(argv[i], "--mode") == 0) mode = value;
            else if (strcmp(argv[i], "--title") == 0) title = value;
            else if (strcmp(argv[i], "--initial") == 0) initial = value;
            else if (strcmp(argv[i], "--name") == 0) name = value;
            else return 2;
        }

        BOOL pickFolder = [mode isEqualToString:@"pick-folder"];
        if (!pickFolder && ![mode isEqualToString:@"save-file"]) return 2;

        NSApplication *app = NSApplication.sharedApplication;
        // Chrome starts CoApp in the background. Use the actual policy after AppKit launches.
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [app finishLaunching];
        if (app.activationPolicy == NSApplicationActivationPolicyProhibited) {
            fputs("File picker activation policy prohibits windows\n", stderr);
            return 2;
        }

        NSSavePanel *panel;
        if (pickFolder) {
            NSOpenPanel *folderPanel = [NSOpenPanel openPanel];
            folderPanel.canChooseDirectories = YES;
            folderPanel.canChooseFiles = NO;
            folderPanel.canCreateDirectories = YES;
            panel = folderPanel;
        } else {
            panel = [NSSavePanel savePanel];
            if (name) panel.nameFieldStringValue = name;
        }
        if (title) panel.message = title;
        BOOL isDirectory = NO;
        if (initial.length && [NSFileManager.defaultManager fileExistsAtPath:initial isDirectory:&isDirectory] && isDirectory) {
            panel.directoryURL = [NSURL fileURLWithPath:initial isDirectory:YES];
        }

        if (@available(macOS 14.0, *)) {
            [app activate];
        } else {
            [app activateIgnoringOtherApps:YES];
        }

        NSModalResponse response = [panel runModal];
        if (response == NSModalResponseCancel) return 1;
        const char *selectedPath = panel.URL.fileSystemRepresentation;
        if (response != NSModalResponseOK || !selectedPath) {
            fputs("File picker did not return a path\n", stderr);
            return 2;
        }
        if (puts(selectedPath) == EOF || fflush(stdout) == EOF) {
            perror("Error writing file picker result");
            return 2;
        }
        return 0;
    }
}
