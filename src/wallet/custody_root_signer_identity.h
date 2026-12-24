#pragma once

// Linux-only dedicated custody build. The public wallet does not include
// this path. Root-owned identity config replaces the per-binary signer ID,
// not the compile-time witness key or native authorization checks.
#include <cerrno>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

namespace crylo_custody
{
inline bool root_identity_directory(const struct stat& s)
{
    return S_ISDIR(s.st_mode) && s.st_uid == 0 &&
        (s.st_mode & 0022) == 0;
}
inline bool root_identity_file(const struct stat& s)
{
    return S_ISREG(s.st_mode) && s.st_uid == 0 && s.st_nlink == 1 &&
        (s.st_mode & 0022) == 0 && s.st_size >= 2 && s.st_size <= 129;
}
inline std::string parse_root_signer_identity(const std::string& bytes)
{
    if (bytes.size() < 2 || bytes.size() > 129 || bytes.back() != '\n')
        return {};
    const std::string id = bytes.substr(0, bytes.size()-1);
    for (char c : id)
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-'))
            return {};
    return id;
}
namespace detail
{
struct identity_fd
{
    const int value;
    explicit identity_fd(int fd): value(fd) {}
    ~identity_fd() { if (value >= 0) close(value); }
    identity_fd(const identity_fd&) = delete;
    identity_fd& operator=(const identity_fd&) = delete;
};
inline bool checked_directory(int fd)
{
    struct stat s{};
    return fd >= 0 && fstat(fd,&s) == 0 && root_identity_directory(s);
}
inline std::string read_identity_fd(int fd)
{
    struct stat first{}, last{};
    if (fd < 0 || fstat(fd,&first) != 0 || !root_identity_file(first))
        return {};
    // Read at most one byte beyond the largest valid file. Do not follow
    // a symlink, accept a FIFO, or trust the length before opening.
    char bytes[130];
    size_t used = 0;
    while (used < sizeof(bytes)) {
        const ssize_t n = read(fd,bytes+used,sizeof(bytes)-used);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return {};
        if (n == 0) break;
        used += static_cast<size_t>(n);
    }
    if (used != static_cast<size_t>(first.st_size) ||
        fstat(fd,&last) != 0 || !root_identity_file(last) ||
        first.st_size != last.st_size ||
        first.st_mtim.tv_sec != last.st_mtim.tv_sec ||
        first.st_mtim.tv_nsec != last.st_mtim.tv_nsec ||
        first.st_ctim.tv_sec != last.st_ctim.tv_sec ||
        first.st_ctim.tv_nsec != last.st_ctim.tv_nsec)
        return {};
    return parse_root_signer_identity(std::string(bytes,used));
}
}
inline std::string read_root_signer_identity()
{
    using detail::identity_fd;
    // A fixed path, opened component-by-component. No environment,
    // caller, socket, CWD or user-writable config selects this identity.
    const int dirflags = O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW;
    identity_fd root(open("/",dirflags));
    if (!detail::checked_directory(root.value)) return {};
    identity_fd etc(openat(root.value,"etc",dirflags));
    if (!detail::checked_directory(etc.value)) return {};
    identity_fd config(openat(etc.value,"crylo-native-signer",dirflags));
    if (!detail::checked_directory(config.value)) return {};
    identity_fd file(openat(config.value,"signer-id",
        O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK));
    return detail::read_identity_fd(file.value);
}
}
