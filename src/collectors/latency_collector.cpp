#include <array>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <csignal>
#include <cstdio>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <thread>

#include <sqlite3.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

namespace {

volatile std::sig_atomic_t g_running = 1;

void handle_signal(int /*signum*/) {
    g_running = 0;
}

// ------------------------------------------------------------
// Execute a SQL statement that doesn't return data (DDL, PRAGMA)
// ------------------------------------------------------------
bool execute_sql(sqlite3* db, const std::string& sql) {
    char* err_msg = nullptr;
    int rc = sqlite3_exec(db, sql.c_str(), nullptr, nullptr, &err_msg);
    if (rc != SQLITE_OK) {
        std::cerr << "SQL error (" << rc << "): "
                  << (err_msg ? err_msg : sqlite3_errmsg(db)) << std::endl;
        sqlite3_free(err_msg);
        return false;
    }
    return true;
}

// ------------------------------------------------------------
// Validate ping target to prevent option/command injection
// Allows hostnames, IPv4, and IPv6 addresses.
// ------------------------------------------------------------
bool is_valid_target(const std::string& target) {
    if (target.empty() || target.size() > 253 || target[0] == '-') {
        return false;
    }
    for (unsigned char c : target) {
        if (!std::isalnum(c) && c != '.' && c != '-' && c != ':') {
            return false;
        }
    }
    return true;
}

// ------------------------------------------------------------
// Run ping directly via fork/execvp (no shell) and capture output
// ------------------------------------------------------------
struct CommandOutput {
    std::string stdout_text;
    int exit_code;
};

CommandOutput run_ping_command(const std::string& target, int timeout_sec) {
    CommandOutput out{"", -1};

    int pipefd[2];
    if (pipe(pipefd) != 0) {
        std::cerr << "pipe() failed!" << std::endl;
        return out;
    }

    pid_t pid = fork();
    if (pid < 0) {
        std::cerr << "fork() failed!" << std::endl;
        close(pipefd[0]);
        close(pipefd[1]);
        return out;
    }

    if (pid == 0) {
        // Child process: redirect stdout & stderr to pipe and exec ping directly
        close(pipefd[0]);
        dup2(pipefd[1], STDOUT_FILENO);
        dup2(pipefd[1], STDERR_FILENO);
        close(pipefd[1]);

        std::string timeout_str = std::to_string(timeout_sec);
        char* const args[] = {
            const_cast<char*>("ping"),
            const_cast<char*>("-n"),
            const_cast<char*>("-c"),
            const_cast<char*>("1"),
            const_cast<char*>("-W"),
            const_cast<char*>(timeout_str.c_str()),
            const_cast<char*>("--"),
            const_cast<char*>(target.c_str()),
            nullptr
        };
        execvp("ping", args);
        _exit(127);
    }

    // Parent process: read output and reap child
    close(pipefd[1]);
    std::array<char, 256> buffer{};
    ssize_t bytes_read = 0;
    while ((bytes_read = read(pipefd[0], buffer.data(), buffer.size())) > 0) {
        out.stdout_text.append(buffer.data(), static_cast<size_t>(bytes_read));
    }
    close(pipefd[0]);

    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) {
            return out;
        }
    }
    if (WIFEXITED(status)) {
        out.exit_code = WEXITSTATUS(status);
    }
    return out;
}

// ------------------------------------------------------------
// Parse ping output to extract latency (ms) and success status
// ------------------------------------------------------------
struct PingResult {
    double latency_ms;
    bool success;
};

PingResult parse_ping_output(const std::string& output, int exit_code) {
    PingResult res{0.0, false};

    if (exit_code != 0) {
        return res;
    }

    // Look for "time=14.2 ms" or "time<1 ms"
    size_t pos = output.find("time=");
    bool is_less_than = false;
    if (pos != std::string::npos) {
        pos += 5;
    } else {
        pos = output.find("time<");
        if (pos != std::string::npos) {
            pos += 5;
            is_less_than = true;
        }
    }

    if (pos != std::string::npos) {
        size_t end = output.find(" ms", pos);
        if (end != std::string::npos) {
            std::string latency_str = output.substr(pos, end - pos);
            try {
                double val = std::stod(latency_str);
                if (std::isfinite(val) && val >= 0.0) {
                    res.latency_ms = is_less_than ? (val * 0.5) : val;
                    res.success = true;
                }
            } catch (...) {
                // Parse failure: treat as unsuccessful
            }
        }
    }
    return res;
}

// ------------------------------------------------------------
// Get current timestamp as canonical UTC ISO-8601 string with Z
// ------------------------------------------------------------
std::string now_utc() {
    auto now = std::chrono::system_clock::now();
    std::time_t t = std::chrono::system_clock::to_time_t(now);
    std::tm tm_buf{};
    gmtime_r(&t, &tm_buf);
    char buf[24];
    std::strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &tm_buf);
    return std::string(buf);
}

// Trim leading/trailing whitespace
std::string trim(const std::string& str) {
    size_t first = str.find_first_not_of(" \t\n\r");
    if (first == std::string::npos) return "";
    size_t last = str.find_last_not_of(" \t\n\r");
    return str.substr(first, last - first + 1);
}

bool load_config(const std::string& filepath,
                 std::string& target,
                 int& interval_sec,
                 int& timeout_sec,
                 std::string& db_path) {
    std::ifstream config_file(filepath);
    if (!config_file.is_open()) {
        std::cerr << "Config file not found: " << filepath << ", using defaults." << std::endl;
        return false;
    }

    std::string line;
    while (std::getline(config_file, line)) {
        size_t comment_pos = line.find('#');
        if (comment_pos != std::string::npos) {
            line = line.substr(0, comment_pos);
        }
        line = trim(line);
        if (line.empty()) continue;

        size_t eq_pos = line.find('=');
        if (eq_pos == std::string::npos) continue;

        std::string key = trim(line.substr(0, eq_pos));
        std::string value = trim(line.substr(eq_pos + 1));

        if (key == "target" && !value.empty()) {
            target = value;
        } else if (key == "interval_seconds") {
            try { interval_sec = std::stoi(value); } catch (...) {}
        } else if (key == "timeout_seconds") {
            try { timeout_sec = std::stoi(value); } catch (...) {}
        } else if (key == "db_path" && !value.empty()) {
            db_path = value;
        }
    }
    return true;
}

// ------------------------------------------------------------
// Database helper operations using parameterized prepared statements
// ------------------------------------------------------------
bool init_database(sqlite3* db) {
    sqlite3_busy_timeout(db, 5000);
    execute_sql(db, "PRAGMA journal_mode=WAL;");
    execute_sql(db, "PRAGMA synchronous=NORMAL;");

    bool ok = true;
    ok &= execute_sql(db,
        "CREATE TABLE IF NOT EXISTS ping_results ("
        "  id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  target TEXT NOT NULL,"
        "  timestamp TEXT NOT NULL,"
        "  latency_ms REAL,"
        "  success INTEGER NOT NULL"
        ");"
    );
    ok &= execute_sql(db,
        "CREATE TABLE IF NOT EXISTS outages ("
        "  id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  start_time TEXT NOT NULL,"
        "  end_time TEXT"
        ");"
    );
    ok &= execute_sql(db,
        "CREATE INDEX IF NOT EXISTS idx_ping_results_timestamp "
        "ON ping_results(timestamp);"
    );
    ok &= execute_sql(db,
        "CREATE INDEX IF NOT EXISTS idx_ping_results_target_timestamp "
        "ON ping_results(target, timestamp);"
    );
    ok &= execute_sql(db,
        "CREATE INDEX IF NOT EXISTS idx_outages_start_time "
        "ON outages(start_time);"
    );
    ok &= execute_sql(db,
        "CREATE INDEX IF NOT EXISTS idx_outages_end_time "
        "ON outages(end_time);"
    );
    return ok;
}

bool insert_ping(sqlite3* db,
                 const std::string& target,
                 const std::string& timestamp,
                 const PingResult& result) {
    const char* sql =
        "INSERT INTO ping_results (target, timestamp, latency_ms, success) "
        "VALUES (?, ?, ?, ?);";
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        std::cerr << "Prepare insert_ping failed: " << sqlite3_errmsg(db) << std::endl;
        return false;
    }

    sqlite3_bind_text(stmt, 1, target.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 2, timestamp.c_str(), -1, SQLITE_TRANSIENT);
    if (result.success) {
        sqlite3_bind_double(stmt, 3, result.latency_ms);
    } else {
        sqlite3_bind_null(stmt, 3);
    }
    sqlite3_bind_int(stmt, 4, result.success ? 1 : 0);

    bool ok = (sqlite3_step(stmt) == SQLITE_DONE);
    if (!ok) {
        std::cerr << "Step insert_ping failed: " << sqlite3_errmsg(db) << std::endl;
    }
    sqlite3_finalize(stmt);
    return ok;
}

bool start_outage(sqlite3* db, const std::string& start_ts) {
    const char* sql = "INSERT INTO outages (start_time) VALUES (?);";
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        std::cerr << "Prepare start_outage failed: " << sqlite3_errmsg(db) << std::endl;
        return false;
    }

    sqlite3_bind_text(stmt, 1, start_ts.c_str(), -1, SQLITE_TRANSIENT);
    bool ok = (sqlite3_step(stmt) == SQLITE_DONE);
    if (!ok) {
        std::cerr << "Step start_outage failed: " << sqlite3_errmsg(db) << std::endl;
    }
    sqlite3_finalize(stmt);
    return ok;
}

// Standard SQL (works even without SQLITE_ENABLE_UPDATE_DELETE_LIMIT)
bool end_active_outages(sqlite3* db, const std::string& end_ts) {
    const char* sql = "UPDATE outages SET end_time = ? WHERE end_time IS NULL;";
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        std::cerr << "Prepare end_active_outages failed: " << sqlite3_errmsg(db) << std::endl;
        return false;
    }

    sqlite3_bind_text(stmt, 1, end_ts.c_str(), -1, SQLITE_TRANSIENT);
    bool ok = (sqlite3_step(stmt) == SQLITE_DONE);
    if (!ok) {
        std::cerr << "Step end_active_outages failed: " << sqlite3_errmsg(db) << std::endl;
    }
    sqlite3_finalize(stmt);
    return ok;
}

// Restore outage state from the database so restarts do not orphan or duplicate outages
void restore_outage_state(sqlite3* db,
                          bool& in_outage,
                          int& consecutive_failures,
                          std::string& first_failure_ts) {
    in_outage = false;
    consecutive_failures = 0;
    first_failure_ts.clear();

    {
        const char* sql = "SELECT id FROM outages WHERE end_time IS NULL ORDER BY id DESC LIMIT 1;";
        sqlite3_stmt* stmt = nullptr;
        if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) == SQLITE_OK) {
            if (sqlite3_step(stmt) == SQLITE_ROW) {
                in_outage = true;
            }
            sqlite3_finalize(stmt);
        }
    }

    {
        const char* sql = "SELECT timestamp, success FROM ping_results ORDER BY id DESC LIMIT 3;";
        sqlite3_stmt* stmt = nullptr;
        if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) == SQLITE_OK) {
            while (sqlite3_step(stmt) == SQLITE_ROW) {
                int success = sqlite3_column_int(stmt, 1);
                if (success == 1) {
                    break;
                }
                consecutive_failures++;
                const unsigned char* ts = sqlite3_column_text(stmt, 0);
                if (ts) {
                    first_failure_ts = reinterpret_cast<const char*>(ts);
                }
            }
            sqlite3_finalize(stmt);
        }
    }
}

void interruptible_sleep_until(std::chrono::steady_clock::time_point target_time) {
    while (g_running) {
        auto now = std::chrono::steady_clock::now();
        if (now >= target_time) {
            break;
        }
        auto remaining = target_time - now;
        auto slice = std::chrono::milliseconds(200);
        std::this_thread::sleep_for(remaining < slice ? remaining : slice);
    }
}

} // namespace

// ------------------------------------------------------------
// Main
// ------------------------------------------------------------
int main(int argc, char* argv[]) {
    std::signal(SIGINT, handle_signal);
    std::signal(SIGTERM, handle_signal);

    // Default configuration
    std::string config_path = "config/config.txt";
    std::string target = "8.8.8.8";
    int interval_sec = 10;
    int timeout_sec = 2;
    std::string db_path = "data/network_health.db";

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if ((arg == "--config" || arg == "-c") && i + 1 < argc) {
            config_path = argv[++i];
        }
    }

    // Load configuration from file (falls back to defaults if missing)
    load_config(config_path, target, interval_sec, timeout_sec, db_path);

    if (!is_valid_target(target)) {
        std::cerr << "Invalid ping target: '" << target << "'" << std::endl;
        return 1;
    }
    if (interval_sec < 1) {
        std::cerr << "Invalid interval_seconds (" << interval_sec << "), clamping to 1s." << std::endl;
        interval_sec = 1;
    }
    if (timeout_sec < 1) {
        std::cerr << "Invalid timeout_seconds (" << timeout_sec << "), clamping to 1s." << std::endl;
        timeout_sec = 1;
    }
    if (timeout_sec >= interval_sec) {
        std::cerr << "Warning: timeout_seconds (" << timeout_sec
                  << ") >= interval_seconds (" << interval_sec << ")." << std::endl;
    }

    // Ensure parent directory for the SQLite database exists
    std::filesystem::path db_fs_path(db_path);
    if (db_fs_path.has_parent_path()) {
        std::error_code ec;
        std::filesystem::create_directories(db_fs_path.parent_path(), ec);
        if (ec) {
            std::cerr << "Failed to create database directory "
                      << db_fs_path.parent_path() << ": " << ec.message() << std::endl;
            return 1;
        }
    }

    // Open SQLite database
    sqlite3* db = nullptr;
    if (sqlite3_open(db_path.c_str(), &db) != SQLITE_OK) {
        std::cerr << "Can't open database: " << (db ? sqlite3_errmsg(db) : "unknown") << std::endl;
        if (db) sqlite3_close(db);
        return 1;
    }

    if (!init_database(db)) {
        std::cerr << "Failed to initialize database schema." << std::endl;
        sqlite3_close(db);
        return 1;
    }

    // Restore outage tracking state across restarts
    int consecutive_failures = 0;
    bool in_outage = false;
    std::string first_failure_ts;
    restore_outage_state(db, in_outage, consecutive_failures, first_failure_ts);

    std::cout << "Latency collector starting. Target: " << target
              << ", interval: " << interval_sec << "s"
              << ", timeout: " << timeout_sec << "s"
              << ", db: " << db_path
              << (in_outage ? " (resuming active outage)" : "") << std::endl;

    const auto interval = std::chrono::seconds(interval_sec);
    auto next_tick = std::chrono::steady_clock::now();

    // Main loop (steady_clock avoids drift caused by ping RTT / timeouts)
    while (g_running) {
        next_tick += interval;

        // 1. Run ping safely without spawning a shell
        CommandOutput cmd_out = run_ping_command(target, timeout_sec);

        // 2. Parse result
        PingResult result = parse_ping_output(cmd_out.stdout_text, cmd_out.exit_code);

        // 3. Insert into database
        std::string ts = now_utc();
        insert_ping(db, target, ts, result);

        // 4. Outage detection logic (3 consecutive failures = outage)
        if (result.success) {
            if (in_outage) {
                if (end_active_outages(db, ts)) {
                    in_outage = false;
                    std::cout << "Outage ended at " << ts << std::endl;
                }
            }
            consecutive_failures = 0;
            first_failure_ts.clear();
        } else {
            if (consecutive_failures == 0) {
                first_failure_ts = ts;
            }
            consecutive_failures++;
            std::cout << "Ping failed (" << consecutive_failures << " consecutive)" << std::endl;
            if (consecutive_failures >= 3 && !in_outage) {
                const std::string& outage_start = first_failure_ts.empty() ? ts : first_failure_ts;
                if (start_outage(db, outage_start)) {
                    in_outage = true;
                    std::cout << "Outage started at " << outage_start << std::endl;
                }
            }
        }

        // 5. Sleep until next scheduled tick (catch up cleanly if system slept)
        auto now = std::chrono::steady_clock::now();
        if (next_tick <= now) {
            next_tick = now;
        } else {
            interruptible_sleep_until(next_tick);
        }
    }

    std::cout << "Latency collector shutting down cleanly." << std::endl;
    sqlite3_close(db);
    return 0;
}
