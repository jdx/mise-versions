#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = [
#     "gitpython>=3.1.40",
#     "requests>=2.31.0"
# ]
# ///
"""
Check if there have been tool updates in the last 24 hours.
If not, tool-analysis.yml sends a mail through facteur.
"""

import os
import git
from datetime import datetime, timedelta, timezone


def get_recent_tool_updates(repo_path=".", hours_back=24):
    """
    Check if there have been any tool updates in the last N hours.
    
    Args:
        repo_path: Path to the git repository
        hours_back: Number of hours to look back
    
    Returns:
        tuple: (bool, list) - (has_updates, list_of_updated_tools)
    """
    repo = git.Repo(repo_path)
    
    # Calculate the time threshold
    since_time = datetime.now() - timedelta(hours=hours_back)
    
    # Get commits that modified files in docs/ directory
    commits = list(repo.iter_commits(
        since=since_time,
        paths="docs/"
    ))
    
    updated_tools = set()
    
    print(f"🔍 Checking for tool updates in the last {hours_back} hours...")
    print(f"📅 Looking for commits since: {since_time.strftime('%Y-%m-%d %H:%M:%S')}")
    print(f"📊 Found {len(commits)} commits to analyze")
    
    for commit in commits:
        print(f"   📝 Commit: {commit.hexsha[:8]} - {commit.summary}")
        
        # Get the files changed in this commit
        if commit.parents:  # Skip initial commit
            for item in commit.diff(commit.parents[0]):
                if item.a_path and item.a_path.startswith('docs/'):
                    # Extract tool name from path
                    path_parts = item.a_path.split('/')
                    if len(path_parts) >= 2:
                        tool_name = path_parts[1]
                        
                        # Skip excluded tools and subdirectories
                        if tool_name in ['aqua-registry'] or tool_name.startswith('python-precompiled'):
                            continue
                            
                        # Only count actual tool files (not subdirectories)
                        if not tool_name.endswith('/') and tool_name:
                            updated_tools.add(tool_name)
                            print(f"      🔧 Tool updated: {tool_name}")
    
    has_updates = len(updated_tools) > 0
    
    if has_updates:
        print(f"✅ Found {len(updated_tools)} tools updated in the last {hours_back} hours:")
        for tool in sorted(updated_tools):
            print(f"   - {tool}")
    else:
        print(f"⚠️  No tool updates found in the last {hours_back} hours")
    
    return has_updates, list(updated_tools)


def last_update_in_week():
    """
    When docs/ last changed, or an empty string if that is over a week ago.
    """
    repo = git.Repo(".")
    commit = next(
        repo.iter_commits(since=datetime.now() - timedelta(days=7), paths="docs/"),
        None,
    )
    if commit is None:
        return ""
    return commit.committed_datetime.astimezone(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')


def write_outputs(**values):
    """
    Hand the result to the workflow, whose mail job sends the warning.
    """
    path = os.environ.get('GITHUB_OUTPUT')
    if not path:
        return
    with open(path, 'a') as output:
        for name, value in values.items():
            output.write(f"{name.replace('_', '-')}={value}\n")


def main():
    print("🔍 Checking for recent tool updates...")
    
    # Check if there have been updates in the last 24 hours
    has_updates, updated_tools = get_recent_tool_updates(hours_back=24)
    
    if has_updates:
        print(f"\n✅ Tool updates are current - {len(updated_tools)} tools updated in the last 24 hours")
    else:
        print("\n⚠️  No tool updates in the last 24 hours - tool-analysis.yml sends a mail")
    write_outputs(stale=str(not has_updates).lower(), last_update=last_update_in_week())


if __name__ == "__main__":
    main()
