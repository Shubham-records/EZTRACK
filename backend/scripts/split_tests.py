"""Share the test files between parallel parts by measured time (for run_tests_fast.sh).

  split_tests.py split PARTS TIMES_FILE   Print one line of test files for each part.
  split_tests.py save OUT_FILE XML...     Write the seconds of each test file from junit XML.
"""

import glob
import re
import sys
import xml.etree.ElementTree as ET

# Seconds for one test in a file that has no saved time.
DEFAULT_SECONDS_PER_TEST = 1.0


def split(parts: int, times_file: str) -> None:
    times = {}
    try:
        with open(times_file, encoding="utf-8") as fh:
            for line in fh:
                name, seconds = line.split()
                times[name] = float(seconds)
    except FileNotFoundError:
        pass
    files = {}
    for path in glob.glob("tests/test_*.py"):
        path = path.replace("\\", "/")
        with open(path, encoding="utf-8") as fh:
            count = len(re.findall(r"def test_", fh.read()))
        files[path] = times.get(path, count * DEFAULT_SECONDS_PER_TEST)
    # Longest file first, each to the part with the least time.
    load = [0.0] * parts
    chosen = [[] for _ in range(parts)]
    for path in sorted(files, key=lambda p: (-files[p], p)):
        i = load.index(min(load))
        load[i] += files[path]
        chosen[i].append(path)
    for names in chosen:
        print(" ".join(names))


def save(out_file: str, xml_files: list[str]) -> None:
    times: dict[str, float] = {}
    for xml_file in xml_files:
        for case in ET.parse(xml_file).iter("testcase"):
            module = case.get("classname", "").split(".")
            if len(module) < 2:
                continue
            path = f"{module[0]}/{module[1]}.py"
            times[path] = times.get(path, 0.0) + float(case.get("time", 0))
    with open(out_file, "w", encoding="utf-8", newline="\n") as fh:
        for path in sorted(times):
            fh.write(f"{path} {times[path]:.1f}\n")


if __name__ == "__main__":
    if sys.argv[1] == "split":
        split(int(sys.argv[2]), sys.argv[3])
    else:
        save(sys.argv[2], sys.argv[3:])
