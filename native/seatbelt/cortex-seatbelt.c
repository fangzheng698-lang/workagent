/*
 * cortex-seatbelt —— 在 macOS seatbelt 沙盒里执行一条命令。
 *
 * ## 为什么需要这个二进制（而不是 spawn sandbox-exec）
 *
 * 对齐 WorkBuddy 的做法：它的 `sandbox-center` 只链接 `libSystem`，
 * 直接调 `sandbox_init` 私有 API，**不 spawn `/usr/bin/sandbox-exec`**。
 *
 * 实测（2026-10-26）：`/usr/bin/sandbox-exec` 在新版 macOS 上自己就跑在
 * 系统沙箱里，从受限父进程调用会得到 `sandbox_apply: Operation not
 * permitted`；而同一台机器上能调 `sandbox_init` 的进程可以成功。
 *
 * ## 关键：apply 必须在**将要 exec 的那个进程自己**里做
 *
 * seatbelt 的语义是"给当前进程（及其未来子进程）加约束"，而且
 * **只能收紧、不能放宽**。所以：
 *   · 若在本进程 apply 后再 fork/exec 子进程 → 子进程继承沙盒（可行）
 *   · 若父进程已受限 → 怎么调都失败（这就是我先前所有失败的原因）
 *
 * 本二进制采用最小形态：**单进程，apply 到自己，然后 exec 目标命令**。
 * 没有常驻、没有 IPC —— 那层等这一步验证通过再加。
 *
 * ## 用法
 *
 *   cortex-seatbelt --profile-file <path> -- <cmd> [args...]
 *   cortex-seatbelt --check            # 只探测本环境能否 apply
 *
 * 退出码：
 *   0-124  目标命令的退出码（透传）
 *   125    profile 文件不可读
 *   126    apply 失败（环境受限，非命令失败）
 *   127    参数错误
 *
 * 126 与"命令失败"严格区分：调用方据此判断"沙箱没起来"而不是
 * "命令跑挂了"。这是 fail-closed 的判据，不能混。
 */

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* sandbox_init 是私有 API：libSystem 里有符号，但 SDK 无公开头文件。
 * 必须手写声明。WorkBuddy 的 sandbox-center 也是这么做的。 */
extern int sandbox_init(const char *profile, unsigned long long flags, char **errorbuf);
extern void sandbox_free_error(char *errorbuf);

#define EXIT_PROFILE_UNREADABLE 125
#define EXIT_APPLY_FAILED 126
#define EXIT_USAGE 127

static void usage(void) {
  fprintf(stderr,
          "用法:\n"
          "  cortex-seatbelt --check\n"
          "  cortex-seatbelt --profile-file <path> -- <cmd> [args...]\n");
}

/* 读整个文件到 NUL 结尾的堆缓冲。失败返回 NULL。 */
static char *read_file(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
  long n = ftell(f);
  if (n < 0) { fclose(f); return NULL; }
  rewind(f);
  char *buf = (char *)malloc((size_t)n + 1);
  if (!buf) { fclose(f); return NULL; }
  size_t got = fread(buf, 1, (size_t)n, f);
  buf[got] = '\0';
  fclose(f);
  return buf;
}

/*
 * 把 profile apply 到当前进程。
 *
 * 注意 flags 传 0：非 0 会走 named profile 语义（需系统内置名字），
 * 我们要的是自定义 profile 字符串，必须 0。
 */
static int apply_profile(const char *profile) {
  char *err = NULL;
  int rc = sandbox_init(profile, 0, &err);
  if (rc != 0) {
    fprintf(stderr, "cortex-seatbelt: sandbox_init 失败: %s\n", err ? err : "(无错误信息)");
    if (err) sandbox_free_error(err);
    return -1;
  }
  if (err) sandbox_free_error(err);
  return 0;
}

int main(int argc, char **argv) {
  const char *profile_path = NULL;
  int i = 0;
  int sep = -1; /* "--" 之后是命令 */

  for (i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--check") == 0) {
      /* 探测：用一个最宽松的 profile 试 apply。
       * 这不是"当前环境一定没问题"的证明 —— 但它能区分
       * "环境受限" 与 "我们代码有问题"，前者退出码 126。 */
      const char *probe = "(version 1)(allow default)";
      if (apply_profile(probe) != 0) return EXIT_APPLY_FAILED;
      printf("APPLY_OK\n");
      return 0;
    }
    if (strcmp(argv[i], "--profile-file") == 0) {
      if (i + 1 >= argc) { usage(); return EXIT_USAGE; }
      profile_path = argv[++i];
      continue;
    }
    if (strcmp(argv[i], "--") == 0) {
      sep = i + 1;
      break;
    }
    usage();
    return EXIT_USAGE;
  }

  if (!profile_path || sep < 0 || sep >= argc) {
    usage();
    return EXIT_USAGE;
  }

  char *profile = read_file(profile_path);
  if (!profile) {
    fprintf(stderr, "cortex-seatbelt: 无法读取 profile: %s (%s)\n",
            profile_path, strerror(errno));
    return EXIT_PROFILE_UNREADABLE;
  }

  /*
   * 顺序很重要：先 apply 再 exec。
   * exec 会保留已应用的沙盒，因此目标命令及其所有子进程都受约束。
   */
  if (apply_profile(profile) != 0) {
    free(profile);
    return EXIT_APPLY_FAILED;
  }
  free(profile);

  execvp(argv[sep], &argv[sep]);

  /* execvp 只在失败时返回 */
  fprintf(stderr, "cortex-seatbelt: 无法执行 %s: %s\n", argv[sep], strerror(errno));
  return 127;
}
