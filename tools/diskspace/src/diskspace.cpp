#include <iostream>
#include <string>
#include <cstdint>
#include <cstdio>

#ifdef _WIN32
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
        std::cerr << "Usage: mvd-diskspace <path>" << std::endl;
        return ERR_ARGS;
    }
    std::uint64_t freeBytes = 0;

#ifdef _WIN32
    std::wstring directory = argv[1];
    if (directory.rfind(L"\\\\", 0) == 0 && directory.back() != L'\\') directory += L'\\';
    ULARGE_INTEGER available;
    if (GetDiskFreeSpaceExW(directory.c_str(), &available, nullptr, nullptr)) {
        freeBytes = static_cast<std::uint64_t>(available.QuadPart);
    } else {
        std::cerr << "Error getting disk space: " << GetLastError() << std::endl;
        return ERR_OS_CALL;
    }
#else
    struct statvfs stat;
    if (statvfs(argv[1], &stat) == 0) {
        // Safe 64-bit multiplication to avoid potential 32-bit overflow
        freeBytes = static_cast<std::uint64_t>(stat.f_bavail) * static_cast<std::uint64_t>(stat.f_frsize);
    } else {
        perror("Error getting disk space");
        return ERR_OS_CALL;
    }
#endif

    std::cout << "FREE_BYTES=" << freeBytes << std::endl;
    return SUCCESS;
}
