#include <errno.h>
#include <inttypes.h>
#include <stdio.h>

#ifdef _WIN32
#include <string>
#include <windows.h>
#else
#include <sys/statvfs.h>
#endif

// Error codes
enum ExitCode {
    SUCCESS = 0,
    ERR_ARGS = 2,
    ERR_OS_CALL = 4
};

#ifdef _WIN32
int wmain(int argc, wchar_t* argv[]) {
#else
int main(int argc, char* argv[]) {
#endif
    if (argc < 2) {
        fputs("Usage: mvd-diskspace <path>\n", stderr);
        return ERR_ARGS;
    }
    uint64_t freeBytes = 0;

#ifdef _WIN32
    std::wstring directory = argv[1];
    if (directory.rfind(L"\\\\", 0) == 0 && directory.back() != L'\\') directory += L'\\';
    ULARGE_INTEGER available;
    if (GetDiskFreeSpaceExW(directory.c_str(), &available, nullptr, nullptr)) {
        freeBytes = available.QuadPart;
    } else {
        fprintf(stderr, "Error getting disk space: %lu\n", GetLastError());
        return ERR_OS_CALL;
    }
#else
    struct statvfs stat;
    if (statvfs(argv[1], &stat) == 0) {
        // Safe 64-bit multiplication to avoid potential 32-bit overflow
        freeBytes = static_cast<uint64_t>(stat.f_bavail) * static_cast<uint64_t>(stat.f_frsize);
    } else {
        const int error = errno;
        perror("Error getting disk space");
        fprintf(stderr, "errno=%d\n", error);
        return ERR_OS_CALL;
    }
#endif

    if (printf("FREE_BYTES=%" PRIu64 "\n", freeBytes) < 0 || fflush(stdout) == EOF) {
        perror("Error writing disk space");
        return ERR_OS_CALL;
    }
    return SUCCESS;
}
