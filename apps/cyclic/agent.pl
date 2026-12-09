#!/usr/bin/env perl
#
#  Cyclic: a software engineer that lives in WhatsApp
#  ==================================================
#
#  Text it a task ("add Jane to the team page"). It checks out a fresh git
#  worktree, lets Claude read and edit the repo, runs lint + build, pushes a
#  branch, opens a pull request, and texts you the link.
#
#  This file is deliberately written the wrong way: one file, Perl, a
#  hand-rolled HTTP server, a TSV file for a database, globals everywhere.
#  Each sin is tagged "CRIME #n" and listed in README.md, so you know what
#  to fix when you rewrite it properly.
#
#  The safety parts (webhook signature check, phone allowlist, path jail,
#  no shell tool, PR-only) are NOT crimes. Keep them in the rewrite.
#
#  perl agent.pl                           run the webhook server
#  perl agent.pl --cli "task"              run one job from your terminal
#  perl agent.pl --cli --dry-run "task"    ...and don't push or open a PR
#

use strict;
use warnings;
use utf8;

use FindBin qw($RealBin);
use IO::Socket::INET;
use POSIX qw(WNOHANG strftime);
use JSON::PP;
use HTTP::Tiny;
use Digest::SHA qw(hmac_sha256_hex sha1_hex);
use File::Find qw(find);
use Cwd qw(realpath);
use File::Path qw(make_path);
use File::Basename qw(dirname);
use Encode qw(decode encode);

binmode STDOUT, ':encoding(UTF-8)';
binmode STDERR, ':encoding(UTF-8)';
$| = 1;
$SIG{PIPE} = 'IGNORE';

# CRIME #1: global state. Every function reads and writes these.
our %CFG;
our $JSON   = JSON::PP->new->utf8->canonical;
our $PRETTY = JSON::PP->new->utf8->canonical->pretty;
our ($REPO, $VAR);
our %RUNNING;    # pid => job id, only meaningful in the server process
our %SEEN;       # WhatsApp message ids we've already handled
our $CLI     = 0;
our $DRY_RUN = 0;

# Secrets we never hand to child processes like `npm run build`.
our @SECRET_VARS = qw(ANTHROPIC_API_KEY WA_ACCESS_TOKEN WA_APP_SECRET WA_VERIFY_TOKEN);

# Build junk that must never be committed, even if a branch's .gitignore forgets it.
our @JUNK_DIRS = qw(node_modules .venv __pycache__ .pytest_cache dist);
our @JUNK_PATHSPECS = map { ":(exclude,glob)**/$_/**" } @JUNK_DIRS;

main() unless caller;

# --------------------------------------------------------------------------
#  config
# --------------------------------------------------------------------------

sub load_config {
    my %file;
    # Hand-rolled .env parser. Values stay in %CFG and never go into %ENV,
    # so child processes don't inherit them.
    if (open my $fh, '<:encoding(UTF-8)', "$RealBin/.env") {
        while (my $line = <$fh>) {
            $line =~ s/\r?\n\z//;
            next if $line =~ /^\s*(#|$)/;
            next unless $line =~ /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/;
            my ($k, $v) = ($1, $2);
            $v =~ s/^(['"])(.*)\1$/$2/;
            $file{$k} = $v;
        }
        close $fh;
    }
    my %defaults = (
        HOST               => '127.0.0.1',
        PORT               => 8787,
        AGENT_MODEL        => 'claude-opus-5-5',
        AGENT_EFFORT       => 'high',
        BASE_BRANCH        => 'main',
        MAX_JOBS           => 2,
        MAX_TURNS          => 80,
        PYTHON             => 'python3',
        WA_GRAPH_VERSION   => 'v26.0',
        WA_API_BASE        => 'https://graph.facebook.com',
        ANTHROPIC_BASE_URL => 'https://api.anthropic.com',
        REPO_DIR           => "$RealBin/../..",
        VAR_DIR            => "$RealBin/var",
        DRY_RUN            => 0,
    );
    for my $k (keys %defaults, @SECRET_VARS, qw(WA_PHONE_NUMBER_ID ALLOWED_NUMBERS)) {
        $CFG{$k} = $ENV{$k} // $file{$k} // $defaults{$k};
    }
    $REPO = realpath($CFG{REPO_DIR}) // die "REPO_DIR $CFG{REPO_DIR} doesn't exist\n";
    make_path($CFG{VAR_DIR});
    $VAR = realpath($CFG{VAR_DIR});
    $DRY_RUN = 1 if $CFG{DRY_RUN};
}

sub main {
    load_config();
    if (@ARGV && $ARGV[0] eq '--cli') {
        shift @ARGV;
        $CLI = 1;
        if (@ARGV && $ARGV[0] eq '--dry-run') { shift @ARGV; $DRY_RUN = 1 }
        my $task = join ' ', @ARGV;
        die "usage: perl agent.pl --cli [--dry-run] \"what you want done\"\n" unless $task =~ /\S/;
        die "Set ANTHROPIC_API_KEY in .env or your environment\n" unless $CFG{ANTHROPIC_API_KEY};
        run_job({ id => next_id(), from => 'you', task => $task });
        return;
    }
    serve();
}

# CRIME #13: logging is print to STDERR with emoji in it.
sub say_log { print STDERR '[' . strftime('%H:%M:%S', localtime) . "] [pid $$] @_\n" }

# --------------------------------------------------------------------------
#  CRIME #2: a hand-rolled HTTP/1.1 server on a raw socket.
#  One request at a time. A slow client blocks everyone for up to 10s.
# --------------------------------------------------------------------------

sub serve {
    for my $k (@SECRET_VARS, qw(WA_PHONE_NUMBER_ID ALLOWED_NUMBERS)) {
        die "Missing $k. Copy .env.example to .env and fill it in.\n" unless length($CFG{$k} // '');
    }
    load_seen();
    my $srv = IO::Socket::INET->new(
        LocalAddr => $CFG{HOST},
        LocalPort => $CFG{PORT},
        Proto     => 'tcp',
        Listen    => 16,
        ReuseAddr => 1,
        Timeout   => 2,    # so accept() wakes up to reap finished jobs
    ) or die "Can't listen on $CFG{HOST}:$CFG{PORT}: $@\n";

    say_log("📞 listening on http://$CFG{HOST}:$CFG{PORT}/webhook (point your tunnel here)");
    say_log("🧪 DRY_RUN is on: no pushes, no PRs") if $DRY_RUN;

    while (1) {
        reap();
        my $c = $srv->accept or next;
        my $req = eval { read_request($c) };
        alarm 0;
        if (!$req) {
            my $why = $@ || 'unknown';
            chomp $why;
            say_log("🚮 bad request: $why");
            respond($c, 400, 'bad request');
            next;
        }

        my $payload;
        if ($req->{path} eq '/health') {
            respond($c, 200, 'ok');
        }
        elsif ($req->{path} ne '/webhook') {
            respond($c, 404, 'not found');
        }
        elsif ($req->{method} eq 'GET') {
            # Meta's one-time "is this your webhook?" handshake
            my $q = $req->{query};
            if (($q->{'hub.mode'} // '') eq 'subscribe' && ($q->{'hub.verify_token'} // '') eq $CFG{WA_VERIFY_TOKEN}) {
                say_log('🤝 webhook verified by Meta');
                respond($c, 200, $q->{'hub.challenge'} // '');
            }
            else {
                respond($c, 403, 'wrong verify token');
            }
        }
        elsif ($req->{method} eq 'POST') {
            if (!signature_ok($req)) {
                say_log('🚨 POST with a bad or missing X-Hub-Signature-256, ignoring');
                respond($c, 401, 'bad signature');
                next;
            }
            $payload = eval { $JSON->decode($req->{body}) };
            # Always 200 a signed request quickly, or Meta retries it for days.
            respond($c, 200, 'ok');
        }
        else {
            respond($c, 405, 'method not allowed');
        }

        handle_payload($srv, $payload) if $payload;
    }
}

sub read_request {
    my ($c) = @_;
    local $SIG{ALRM} = sub { die "client too slow\n" };
    alarm 10;
    binmode $c, ':raw';

    my $line = <$c> // die "no request line\n";
    $line =~ m{^([A-Z]+) (\S+) HTTP/1\.[01]\r?\n\z} or die "weird request line\n";
    my ($method, $target) = ($1, $2);

    my %h;
    while (defined(my $l = <$c>)) {
        $l =~ s/\r?\n\z//;
        last if $l eq '';
        my ($k, $v) = $l =~ /^([^:]+):\s*(.*)$/ or next;
        $h{lc $k} = $v;
        die "too many headers\n" if keys %h > 100;
    }

    my $body = '';
    if (($h{'transfer-encoding'} // '') =~ /chunked/i) {
        while (1) {
            my $size = <$c> // die "chunk size missing\n";
            $size =~ s/[;\r\n].*//s;
            die "bad chunk size\n" unless $size =~ /^[0-9a-fA-F]+$/;
            my $n = hex $size;
            last if $n == 0;
            die "body too big\n" if length($body) + $n > 1_000_000;
            read_exact($c, \$body, $n);
            <$c>;    # the CRLF after each chunk
        }
        while (defined(my $l = <$c>)) { last if $l =~ /^\r?\n\z/ }    # trailers
    }
    else {
        my $len = $h{'content-length'} // 0;
        die "bad content-length\n" unless $len =~ /^\d+$/ && $len <= 1_000_000;
        read_exact($c, \$body, $len);
    }
    alarm 0;

    my ($path, $qs) = split /\?/, $target, 2;
    my %q;
    for my $pair (split /&/, $qs // '') {
        my ($k, $v) = split /=/, $pair, 2;
        $q{ url_decode($k) } = url_decode($v // '');
    }
    return { method => $method, path => $path, query => \%q, headers => \%h, body => $body };
}

sub read_exact {
    my ($c, $buf, $n) = @_;
    my $want = length($$buf) + $n;
    while (length($$buf) < $want) {
        my $got = read($c, $$buf, $want - length($$buf), length($$buf));
        die "connection closed mid-body\n" unless $got;
    }
}

sub url_decode {
    my ($s) = @_;
    $s =~ tr/+/ /;
    $s =~ s/%([0-9A-Fa-f]{2})/chr hex $1/ge;
    return decode('UTF-8', $s);
}

sub respond {
    my ($c, $code, $body) = @_;
    my %reason = (200 => 'OK', 400 => 'Bad Request', 401 => 'Unauthorized', 403 => 'Forbidden',
                  404 => 'Not Found', 405 => 'Method Not Allowed');
    my $bytes = encode('UTF-8', $body // '');
    print $c "HTTP/1.1 $code $reason{$code}\r\n"
           . "Content-Type: text/plain; charset=utf-8\r\n"
           . 'Content-Length: ' . length($bytes) . "\r\n"
           . "Connection: close\r\n\r\n"
           . $bytes;
    close $c;
}

sub signature_ok {
    my ($req) = @_;
    my $got = lc($req->{headers}{'x-hub-signature-256'} // '');
    $got =~ s/^sha256=// or return 0;
    my $want = hmac_sha256_hex($req->{body}, $CFG{WA_APP_SECRET});
    return 0 unless length $got == length $want;
    my $diff = 0;
    $diff |= ord(substr $got, $_, 1) ^ ord(substr $want, $_, 1) for 0 .. length($want) - 1;
    return $diff == 0;
}

sub reap {
    while ((my $pid = waitpid(-1, WNOHANG)) > 0) {
        my $id = delete $RUNNING{$pid};
        say_log("🧹 job #$id process exited") if defined $id;
    }
}

# --------------------------------------------------------------------------
#  WhatsApp in and out
# --------------------------------------------------------------------------

sub handle_payload {
    my ($srv, $p) = @_;
    for my $entry (@{ $p->{entry} // [] }) {
        for my $change (@{ $entry->{changes} // [] }) {
            # "statuses" (sent/delivered/read receipts) also land here. We skip them.
            for my $m (@{ $change->{value}{messages} // [] }) {
                eval { handle_message($srv, $m); 1 } or say_log("💥 handle_message: $@");
            }
        }
    }
}

sub handle_message {
    my ($srv, $m) = @_;
    my $from = $m->{from} // return;
    my $mid  = $m->{id}   // return;
    return if $SEEN{$mid};
    remember_seen($mid);

    unless (number_allowed($from)) {
        say_log('🙅 message from a number that is not in ALLOWED_NUMBERS, ignoring');
        return;
    }
    if (time - ($m->{timestamp} // time) > 600) {
        wa_send($from, "😴 I was offline when you sent that. Send it again if you still want it.");
        return;
    }
    if (($m->{type} // '') ne 'text') {
        wa_send($from, "I can only read text messages. Type out what you need.");
        return;
    }

    my $text = $m->{text}{body} // '';
    $text =~ s/^\s+|\s+$//g;
    return unless length $text;

    if ($text =~ /^help$/i)   { wa_send($from, help_text()); return }
    if ($text =~ /^status$/i) { wa_send($from, status_report()); return }

    # CRIME #3: no queue. If we're full, we just say no.
    if (keys %RUNNING >= $CFG{MAX_JOBS}) {
        wa_send($from, "🫠 I'm already doing $CFG{MAX_JOBS} things. Try again in a few minutes.");
        return;
    }

    # CRIME #14: no memory. Every message is a brand-new job that knows
    # nothing about earlier messages or the PRs it already opened.
    my $job = { id => next_id(), from => $from, task => $text };
    my $pid = fork();
    if (!defined $pid) {
        wa_send($from, "💥 Couldn't start a job (fork failed: $!).");
        return;
    }
    if ($pid == 0) {
        $srv->close;
        run_job($job);
        exit 0;
    }
    $RUNNING{$pid} = $job->{id};
    say_log("🚀 job #$job->{id} started as pid $pid");
}

sub number_allowed {
    my ($from) = @_;
    (my $d = $from) =~ s/\D//g;
    for my $n (split /,/, $CFG{ALLOWED_NUMBERS} // '') {
        $n =~ s/\D//g;
        return 1 if length $n && $n eq $d;
    }
    return 0;
}

sub help_text {
    return join "\n",
        "Hi, I'm Cyclic. Text me a task and I'll open a pull request on the BPAT repo.",
        'I can change the website or build new things, like GIS tools and small services.',
        '',
        'e.g.',
        '• "Add Jane Doe to the team page as outreach lead"',
        '• "Make a Python tool that turns BikeSpace reports into a GeoJSON heatmap grid"',
        '• "Make a small API that returns the nearest bike racks to a lat/lng"',
        '',
        'Commands:',
        '• status: my last few jobs',
        '• help: this message',
        '',
        "Every message starts a fresh job. I can't see your earlier messages, so give me the full picture each time.";
}

sub wa_send {
    my ($to, $text) = @_;
    # CRIME #11: long messages get chopped, not split.
    $text = substr($text, 0, 3900) . "\n…(cut off, WhatsApp caps messages at 4096 characters)" if length $text > 3950;
    if ($CLI) { print "\n📱 $text\n"; return 1 }
    my $url = "$CFG{WA_API_BASE}/$CFG{WA_GRAPH_VERSION}/$CFG{WA_PHONE_NUMBER_ID}/messages";
    my $res = http()->post($url, {
        headers => { Authorization => "Bearer $CFG{WA_ACCESS_TOKEN}", 'Content-Type' => 'application/json' },
        content => $JSON->encode({
            messaging_product => 'whatsapp',
            recipient_type    => 'individual',
            to                => $to,
            type              => 'text',
            text              => { body => $text },
        }),
    });
    say_log("📵 WhatsApp send failed: $res->{status} " . substr($res->{content} // '', 0, 300)) unless $res->{success};
    return $res->{success};
}

sub http { HTTP::Tiny->new(timeout => 900, verify_SSL => 1, agent => 'cyclic/0.0.1 ') }

# --------------------------------------------------------------------------
#  CRIME #4: the "database" is a TSV file that several processes append to.
#  The last line for a job id wins. No locking, no schema, no migrations.
# --------------------------------------------------------------------------

sub next_id {
    my $file = "$VAR/next_id";
    my $id = 1;
    if (open my $fh, '<', $file) { $id = (<$fh> // 1) + 0 || 1; close $fh }
    open my $fh, '>', $file or die "can't write $file: $!\n";
    print $fh $id + 1;
    close $fh;
    return $id;
}

sub job_status {
    my ($job, $status) = @_;
    $job->{status} = $status;
    (my $task = $job->{task}) =~ s/\s+/ /g;
    open my $fh, '>>:encoding(UTF-8)', "$VAR/jobs.tsv" or return;
    print $fh join("\t", time, $job->{id}, $status, $job->{branch} // '-', $job->{url} // '-', substr($task, 0, 120)), "\n";
    close $fh;
}

sub status_report {
    my %last;
    if (open my $fh, '<:encoding(UTF-8)', "$VAR/jobs.tsv") {
        while (my $line = <$fh>) {
            chomp $line;
            my (undef, $id, $status, undef, $url, $task) = split /\t/, $line;
            next unless defined $task;
            $last{$id} = { status => $status, url => $url, task => $task };
        }
        close $fh;
    }
    my @ids = (sort { $b <=> $a } keys %last)[0 .. 4];
    my @lines = map {
        my $j = $last{$_};
        "#$_ $j->{status}: " . substr($j->{task}, 0, 60) . ($j->{url} ne '-' ? "\n   $j->{url}" : '')
    } grep { defined } @ids;
    return join "\n", 'Running right now: ' . scalar(keys %RUNNING), '', (@lines ? @lines : 'No jobs yet.');
}

sub load_seen {
    open my $fh, '<', "$VAR/seen.txt" or return;
    while (my $id = <$fh>) { chomp $id; $SEEN{$id} = 1 }
    close $fh;
}

sub remember_seen {
    my ($id) = @_;
    $SEEN{$id} = 1;
    open my $fh, '>>', "$VAR/seen.txt" or return;
    print $fh "$id\n";
    close $fh;
}

# --------------------------------------------------------------------------
#  a job: worktree -> agent loop -> checks -> commit -> push -> PR
# --------------------------------------------------------------------------

sub run_job {
    my ($job) = @_;
    my $ok  = eval { do_job($job); 1 };
    my $err = $@;
    eval { cleanup_job($job) };
    say_log("🧽 cleanup for job #$job->{id} failed: $@") if $@;
    return if $ok;
    chomp $err;
    say_log("💥 job #$job->{id} died: $err");
    job_status($job, 'failed');
    wa_send($job->{from}, "💥 Job #$job->{id} fell over:\n$err");
}

sub do_job {
    my ($job) = @_;
    my $id = $job->{id};
    job_status($job, 'running');
    wa_send($job->{from}, "👷 On it. This is job #$id. I'll text you when there's a PR.");

    my ($code, $out) = run_cmd({}, 'git', '-C', $REPO, 'fetch', '--quiet', 'origin', $CFG{BASE_BRANCH});
    die "git fetch failed:\n$out" if $code;

    (my $slug = lc $job->{task}) =~ s/[^a-z0-9]+/-/g;
    $slug =~ s/^-+|-+$//g;
    $slug =~ s/^(.{1,40})-.*$/$1/ if length $slug > 40;    # cut at a word break
    $job->{branch} = "cyclic/$id-" . (substr($slug, 0, 40) || 'task');
    $job->{wt}     = "$VAR/worktrees/job-$id";
    # Job ids restart if someone wipes var/, so never trust them to be unique.
    if (branch_exists($job->{branch}) || -e $job->{wt}) {
        $job->{branch} .= '-' . time;
        $job->{wt}     .= '-' . time;
    }

    run_cmd({}, 'git', '-C', $REPO, 'worktree', 'prune');
    ($code, $out) = run_cmd({}, 'git', '-C', $REPO, 'worktree', 'add', '--quiet', '-b', $job->{branch},
                            $job->{wt}, "origin/$CFG{BASE_BRANCH}");
    die "git worktree add failed:\n$out" if $code;
    $job->{made_worktree} = 1;

    agent_loop($job);

    (undef, my $dirty) = run_cmd({}, 'git', '-C', $job->{wt}, 'status', '--porcelain');
    if ($dirty !~ /\S/) {
        job_status($job, 'no-changes');
        wa_send($job->{from}, $job->{final_text} =~ /\S/ ? $job->{final_text} : "Done, but I didn't change anything.");
        return;
    }

    my $sub = $job->{submitted} // {
        title   => "Chore: agent job #$id",
        summary => $job->{final_text} =~ /\S/ ? $job->{final_text} : '(The agent stopped before writing a summary.)',
    };

    # Trust, but verify: run the checks ourselves, whatever the agent claimed.
    my $checks = eval { run_checks($job) } // { ok => 0, report => "Couldn't run checks: $@" };
    my $draft  = !$checks->{ok} || !$job->{submitted};

    run_cmd({}, 'git', '-C', $job->{wt}, 'add', '-A', '--', '.', @JUNK_PATHSPECS);
    ($code, $out) = run_cmd({}, 'git', '-C', $job->{wt}, 'commit', '--quiet', '-m', $sub->{title},
                            '-m', "$sub->{summary}\n\nWritten by Cyclic (WhatsApp job #$id).");
    die "git commit failed:\n$out" if $code;

    my $verdict = $checks->{ok} ? 'Checks pass.' : 'Checks FAIL, so this is a draft.';
    if ($DRY_RUN) {
        job_status($job, 'dry-run');
        wa_send($job->{from}, "🧪 Dry run, nothing pushed. $verdict\n\n$sub->{title}\n$sub->{summary}\n\n"
                            . "Branch $job->{branch} is in $job->{wt}");
        return;
    }

    ($code, $out) = run_cmd({}, 'git', '-C', $job->{wt}, 'push', '--quiet', '-u', 'origin', $job->{branch});
    die "git push failed:\n$out" if $code;
    $job->{pushed} = 1;

    my $body = "$sub->{summary}\n\n---\n"
             . "Opened by Cyclic from WhatsApp (job #$id). $verdict\n\n"
             . "Original request:\n\n" . join("\n", map { "> $_" } split /\n/, $job->{task}) . "\n";
    $body .= "\n<details><summary>Check output</summary>\n\n```\n$checks->{report}\n```\n</details>\n" unless $checks->{ok};

    ($code, $out) = run_cmd({ cwd => $job->{wt} }, 'gh', 'pr', 'create', '--base', $CFG{BASE_BRANCH},
                            '--head', $job->{branch}, '--title', $sub->{title}, '--body', $body,
                            ($draft ? '--draft' : ()));
    die "Pushed $job->{branch}, but gh pr create failed:\n$out" if $code;
    ($job->{url}) = $out =~ m{(https://\S+/pull/\d+)};
    $job->{url} //= "(couldn't find the PR link, check branch $job->{branch})";

    job_status($job, $draft ? 'draft-pr' : 'pr-open');
    wa_send($job->{from}, ($draft ? '📝 Draft PR' : '✅ PR') . ": $job->{url}\n\n$sub->{title}\n$sub->{summary}\n\n$verdict");
}

sub branch_exists {
    my ($branch) = @_;
    my ($local) = run_cmd({}, 'git', '-C', $REPO, 'rev-parse', '--verify', '--quiet', "refs/heads/$branch");
    return 1 if $local == 0;
    my ($remote) = run_cmd({ timeout => 30 }, 'git', '-C', $REPO, 'ls-remote', '--exit-code', '--heads', 'origin', $branch);
    return $remote == 0;
}

sub cleanup_job {
    my ($job) = @_;
    return unless $job->{made_worktree};
    return if $DRY_RUN;    # leave it so you can poke at what the agent did
    run_cmd({}, 'git', '-C', $REPO, 'worktree', 'remove', '--force', $job->{wt});
    # Keep the local branch unless it made it to GitHub, so work isn't lost.
    run_cmd({}, 'git', '-C', $REPO, 'branch', '-D', $job->{branch}) if $job->{pushed};
}

# --------------------------------------------------------------------------
#  the agent loop
#
#  CRIME #6: no streaming. Each Claude call is one blocking HTTP request
#  that can take minutes, and progress only arrives between calls.
#  CRIME #7: no context management. The whole transcript is resent every
#  turn (prompt caching softens it) until MAX_TURNS runs out.
# --------------------------------------------------------------------------

sub system_prompt {
    return <<"PROMPT";
You are Cyclic, a software engineer for BPAT, the Bike Parking Alliance of Toronto. BPAT maps where Toronto is missing bike parking, makes the case to property owners, and helps get racks in the ground. Team members send you tasks over WhatsApp: changes to the website, and new projects such as GIS tools, data scripts, and small services. You work in a fresh git worktree of the BPAT monorepo, checked out from the $CFG{BASE_BRANCH} branch. Your work ships as a pull request that a person reviews before it merges.

The repo root is /repo. Give tools paths relative to it (apps/web/src/App.tsx) or starting with /repo/.

Layout:
- Start by reading /repo/AGENTS.md, the team's engineering decisions, and follow it.
- Every project has its own folder under apps/. Then view /repo/apps and read /repo/README.md, which lists the apps.
- apps/web: the public website at bpat.ca (React 19, TypeScript, Vite, Tailwind CSS 4). Read apps/web/README.md before changing it. It has the design rules, the routes, and the checklist for adding pages.
- apps/cyclic: you. Leave it alone unless the task is about you.

Changing an existing app:
- Read the relevant code before you edit. Match its style and the rules in its README.
- Keep the change as small as the task allows. No drive-by refactors.

Creating a new app:
- Put it in its own folder, apps/<short-kebab-name>/, never inside another app.
- Use a stack that run_checks understands:
  - Python 3 for GIS and data work: geopandas, shapely, and pyproj, with pyogrio for reading and writing files. List every dependency, pytest included, in requirements.txt.
  - TypeScript on Node 22 for HTTP services, and for geometry code that the website could share, such as Turf. Give package.json lint, test, and build scripts.
- Give it a README.md that says what it does, how to run it, its inputs and outputs, and any environment variables it reads.
- Write a few tests. They must not touch the network, so use small hand-made fixtures, like a handful of GeoJSON features, not real datasets.
- Read secrets and API URLs from environment variables. Never commit secrets or large data files.
- Add a job for the app to /repo/.github/workflows/ci.yml, and a row to the apps table in /repo/README.md.
- Don't set up hosting or deploys. Explain how to run it locally in its README.

Data BPAT already uses:
- The Gap Map reads bike parking reports from the BikeSpace API, https://api-dev.bikespace.ca/api/v2 (GET /submissions?limit=100). apps/web/src/pages/MapPage.tsx shows how.
- The City of Toronto publishes open data at https://open.toronto.ca.
You can't download anything yourself, so write code that fetches data when it runs.

Finishing:
- After editing, call run_checks. It checks every app you changed. If anything fails, fix it and run it again.
- When the checks pass, call submit_work with a title and a short summary.
- If the message is a question, a greeting, or too vague to act on, don't edit anything. Reply in plain text with your answer or one clarifying question. Each WhatsApp message starts a new job, so ask them to resend the whole task with the details.

You can't run shell commands or browse the web. run_checks installs the dependencies you list in package.json or requirements.txt. If a task needs anything else, say so in plain text instead of guessing.

Your progress notes between tool calls are forwarded to WhatsApp. Keep each one to a short sentence.
PROMPT
}

sub tools {
    my $obj = sub { +{ type => 'object', properties => +{@_} } };
    return [
        { type => 'text_editor_20250728', name => 'str_replace_based_edit_tool', max_characters => 30000 },
        {
            name         => 'search_code',
            description  => 'Search the repo with git grep (extended regex, case sensitive). Skips gitignored files such as node_modules and dist. Returns up to 200 file:line:text matches.',
            input_schema => {
                %{ $obj->(
                    pattern => { type => 'string', description => 'Extended regex, e.g. "BlogsPage" or "useEffect\\("' },
                    path    => { type => 'string', description => 'Optional file or folder to search, relative to the repo root, e.g. "apps/web/src"' },
                ) },
                required => ['pattern'],
            },
        },
        {
            name         => 'run_checks',
            description  => join(' ',
                'Check one app, or every app you have changed if you leave out app.',
                'It installs dependencies first, and again whenever you change them.',
                'Node apps (package.json): npm ci or npm install, then whichever of the lint, typecheck, test, and build scripts exist.',
                'Python apps (requirements.txt or pyproject.toml): a .venv, pip install, a compile check, then pytest if there are tests.',
                'Perl: perl -c. Takes 30 seconds to a few minutes. Returns pass or fail and the end of each output.'),
            input_schema => $obj->(
                app => { type => 'string', description => 'Folder name under apps/, e.g. "web". Leave it out to check every app you changed.' },
            ),
        },
        {
            name         => 'git_diff',
            description  => 'Show the diff of everything you have changed so far, new files included.',
            input_schema => $obj->(),
        },
        {
            name         => 'submit_work',
            description  => 'Call once, when you are finished and the checks pass. Your changes are committed, pushed to a new branch, and opened as a pull request. Do not call it if you changed nothing.',
            input_schema => {
                %{ $obj->(
                    title   => { type => 'string', description => 'PR title and commit message in the repo style, e.g. "Feat: add blog page" or "Fix: footer email". Under 72 characters.' },
                    summary => { type => 'string', description => 'What you changed and why, in a few short plain-text lines. Goes in the PR description and the WhatsApp reply.' },
                ) },
                required => [ 'title', 'summary' ],
            },
        },
    ];
}

sub agent_loop {
    my ($job) = @_;
    my @messages = ({ role => 'user', content => [ { type => 'text', text => "Task from WhatsApp:\n\n$job->{task}" } ] });
    $job->{final_text} = '';

    for my $turn (1 .. $CFG{MAX_TURNS}) {
        my $resp = claude(\@messages);
        my $u = $resp->{usage} // {};
        say_log(sprintf '🧠 job #%d turn %d: %s, in %d (+%d cached), out %d', $job->{id}, $turn,
                $resp->{stop_reason} // '?', $u->{input_tokens} // 0, $u->{cache_read_input_tokens} // 0, $u->{output_tokens} // 0);

        # Append the assistant turn exactly as it came back: thinking blocks,
        # fallback blocks and all. Never edit history.
        push @messages, { role => 'assistant', content => $resp->{content} };
        save_transcript($job, \@messages);

        my (@uses, @text);
        # Careful: only read one level deep here. Perl autovivifies nested
        # lookups like $blk->{from}{model}, which would quietly edit history.
        for my $blk (@{ $resp->{content} // [] }) {
            my $type = $blk->{type} // '';
            if    ($type eq 'tool_use') { push @uses, $blk }
            elsif ($type eq 'text')     { push @text, $blk->{text} }
            elsif ($type eq 'thinking' && length($blk->{thinking} // '')) { progress($job, $blk->{thinking}) }
            elsif ($type eq 'fallback') { say_log('🔀 a fallback model took over after a refusal') }
        }
        $job->{final_text} = join("\n\n", @text) if @text;

        my $stop = $resp->{stop_reason} // '';
        if ($stop eq 'refusal') {
            my $cat = $resp->{stop_details}{category} // 'no category';
            die "Claude declined this task ($cat).\n";
        }
        if ($stop eq 'max_tokens') {
            if (@uses) {
                push @messages, { role => 'user', content => [ map { {
                    type => 'tool_result', tool_use_id => $_->{id}, is_error => JSON::PP::true,
                    content => 'Your turn hit the output limit and was cut off, so this call was not run. Try again in smaller steps.',
                } } @uses ] };
            }
            else {
                push @messages, { role => 'user', content => [ { type => 'text', text => 'You hit the output limit. Carry on.' } ] };
            }
            next;
        }
        last unless @uses;

        # Run every tool call from this turn and send all results back in one message.
        my @results;
        for my $use (@uses) {
            my ($out, $is_err) = run_tool($job, $use);
            push @results, {
                type => 'tool_result', tool_use_id => $use->{id}, content => $out,
                ($is_err ? (is_error => JSON::PP::true) : ()),
            };
        }
        push @messages, { role => 'user', content => \@results };
        save_transcript($job, \@messages);
        return if $job->{submitted};
    }
    $job->{final_text} ||= "I ran out of turns (MAX_TURNS=$CFG{MAX_TURNS}) before finishing.";
}

sub claude {
    my ($messages) = @_;
    my $model = $CFG{AGENT_MODEL};
    my $body = $JSON->encode({
        model         => $model,
        max_tokens    => 16000,
        system        => system_prompt(),
        tools         => tools(),
        messages      => $messages,
        # Progress notes between tool calls come back as thinking blocks with text.
        thinking      => { type => 'adaptive', display => 'updates' },
        output_config => { effort => $CFG{AGENT_EFFORT} },
        # Caches the growing transcript so each turn only pays for what's new.
        cache_control => { type => 'ephemeral' },
        # CRIME #12: feature detection by regex on the model name.
        ($model =~ /opus-5|sonnet-5-5|fable-5/ ? (fallbacks => 'default') : ()),
    });

    # CRIME #10: hand-rolled retries with exponential backoff.
    for my $attempt (1 .. 5) {
        my $res = http()->post("$CFG{ANTHROPIC_BASE_URL}/v1/messages", {
            headers => {
                'x-api-key'         => $CFG{ANTHROPIC_API_KEY},
                'anthropic-version' => '2026-10-21',
                'anthropic-beta'    => 'thinking-display-updates-2026-08-18,server-side-fallback-2026-07-01',
                'content-type'      => 'application/json',
            },
            content => $body,
        });
        return $JSON->decode($res->{content}) if $res->{success};

        my $status = $res->{status};
        # 599 is HTTP::Tiny's code for "couldn't connect / timed out"
        if ($status == 429 || $status >= 500) {
            my $wait = $res->{headers}{'retry-after'};
            $wait = 3 * 2**$attempt unless defined $wait && $wait =~ /^\d+$/;
            $wait = 60 if $wait > 60;
            say_log("⏳ Claude API said $status, retrying in ${wait}s (attempt $attempt of 5)");
            sleep $wait;
            next;
        }
        die "Claude API error $status: " . substr($res->{content} // '', 0, 500) . "\n";
    }
    die "Claude API kept failing, so I gave up.\n";
}

sub progress {
    my ($job, $note) = @_;
    $note =~ s/\s+/ /g;
    $note = substr($note, 0, 280);
    if ($CLI) { print "  💭 $note\n"; return }
    # CRIME #9: throttle by dropping all but the newest note in each 45 seconds.
    return if time - ($job->{last_note_at} // 0) < 45;
    $job->{last_note_at} = time;
    wa_send($job->{from}, "💭 $note");
}

sub save_transcript {
    my ($job, $messages) = @_;
    make_path("$VAR/logs");
    open my $fh, '>:raw', "$VAR/logs/job-$job->{id}.json" or return;
    print $fh $PRETTY->encode({ task => $job->{task}, messages => $messages });
    close $fh;
}

# --------------------------------------------------------------------------
#  tools
#
#  CRIME #8: the "sandbox" is path checks plus not giving the model a shell.
#  A real one is a container or VM.
# --------------------------------------------------------------------------

sub run_tool {
    my ($job, $use) = @_;
    # Work on a copy so nothing we do can change the history we send back.
    my $in   = $JSON->decode($JSON->encode($use->{input} // {}));
    my $name = $use->{name} // '';
    my $out  = eval {
        if    ($name eq 'str_replace_based_edit_tool') { editor($job, $in) }
        elsif ($name eq 'search_code')                 { search_code($job, $in) }
        elsif ($name eq 'run_checks')                  { run_checks($job, $in->{app})->{report} }
        elsif ($name eq 'git_diff')                    { git_diff($job) }
        elsif ($name eq 'submit_work') {
            die "title and summary are both required\n" unless ($in->{title} // '') =~ /\S/ && ($in->{summary} // '') =~ /\S/;
            $job->{submitted} = { title => $in->{title}, summary => $in->{summary} };
            'Submitted. The pull request is being opened. You are done.';
        }
        else { die "There is no tool called $name.\n" }
    };
    return ("Error: $@", 1) unless defined $out;
    return ($out, 0);
}

# Turn a model-supplied path into a real path inside the worktree, or die.
sub safe_path {
    my ($job, $p) = @_;
    $p //= '';
    $p =~ s{^/repo(?=/|$)}{};
    $p =~ s{^/+}{};
    my @parts = grep { length && $_ ne '.' } split m{/+}, $p;
    die "That path goes outside the repo.\n"      if grep { $_ eq '..' } @parts;
    die "The .git folder is off limits.\n"         if grep { $_ eq '.git' } @parts;
    die ".env files are off limits.\n"             if @parts && $parts[-1] =~ /^\.env(\..+)?$/ && $parts[-1] ne '.env.example';
    my $full = join '/', $job->{wt}, @parts;

    # Resolve symlinks on the deepest part that exists and make sure we're still inside.
    my $probe = $full;
    $probe = dirname($probe) until -e $probe || $probe eq $job->{wt};
    my $real = realpath($probe) // die "Can't resolve that path.\n";
    my $root = realpath($job->{wt});
    die "That path goes outside the repo (symlink).\n" unless $real eq $root || index($real, "$root/") == 0;
    return ($full, join('/', @parts) || '.');
}

sub editor {
    my ($job, $in) = @_;
    my $cmd = $in->{command} // '';
    my ($full, $rel) = safe_path($job, $in->{path});

    if ($cmd eq 'view') {
        return join("\n", "$rel/", list_dir($full, 0)) if -d $full;
        die "$rel doesn't exist.\n" unless -f $full;
        my @lines = split /\n/, read_text($full, $rel), -1;
        pop @lines if @lines && $lines[-1] eq '';
        my ($from, $to) = (1, scalar @lines);
        if (ref $in->{view_range} eq 'ARRAY') {
            ($from, $to) = @{ $in->{view_range} };
            $from = 1 if !$from || $from < 1;
            $to = @lines if !defined $to || $to < 0 || $to > @lines;
        }
        return "(no lines in that range; the file has " . scalar(@lines) . ')' if $from > $to;
        my $n   = $from;
        my $out = join "\n", map { sprintf "%6d\t%s", $n++, $_ } @lines[ $from - 1 .. $to - 1 ];
        return length $out > 30000 ? substr($out, 0, 30000) . "\n…(cut off, use view_range to see the rest)" : $out;
    }
    if ($cmd eq 'create') {
        die "file_text is required.\n" unless defined $in->{file_text};
        my $existed = -e $full;
        make_path(dirname($full));
        write_text($full, $in->{file_text});
        return ($existed ? 'Overwrote' : 'Created') . " $rel.";
    }
    if ($cmd eq 'str_replace') {
        my $old = $in->{old_str} // '';
        my $new = $in->{new_str} // '';
        die "old_str can't be empty.\n" unless length $old;
        my $text  = read_text($full, $rel);
        my $count = () = $text =~ /\Q$old\E/g;
        die "old_str wasn't found in $rel. View the file and copy the text exactly, whitespace included.\n" if $count == 0;
        die "old_str appears $count times in $rel. Include more surrounding lines so it matches once.\n" if $count > 1;
        substr($text, index($text, $old), length $old) = $new;
        write_text($full, $text);
        return "Edited $rel.";
    }
    if ($cmd eq 'insert') {
        my $at  = $in->{insert_line};
        my $ins = $in->{insert_text} // $in->{new_str};
        die "insert_text is required.\n" unless defined $ins;
        my @lines = split /(?<=\n)/, read_text($full, $rel);
        die "insert_line must be a number from 0 to " . scalar(@lines) . ".\n"
            unless defined $at && $at =~ /^\d+$/ && $at <= @lines;
        $lines[-1] .= "\n" if $at == @lines && @lines && $lines[-1] !~ /\n\z/;
        $ins .= "\n" unless $ins =~ /\n\z/;
        splice @lines, $at, 0, $ins;
        write_text($full, join '', @lines);
        return "Inserted text after line $at of $rel.";
    }
    die "Unsupported command '$cmd'. Use view, create, str_replace or insert.\n";
}

sub list_dir {
    my ($dir, $depth) = @_;
    opendir(my $dh, $dir) or die "Can't open that folder: $!\n";
    my %skip = map { $_ => 1 } '.', '..', '.git', @JUNK_DIRS;
    my @kids = sort grep { !$skip{$_} && !/\.egg-info$/ } readdir $dh;
    closedir $dh;
    my @out;
    for my $k (@kids) {
        my $p = "$dir/$k";
        push @out, ('  ' x ($depth + 1)) . $k . (-d $p ? '/' : '');
        push @out, list_dir($p, $depth + 1) if -d $p && !-l $p && $depth < 1;
    }
    return @out;
}

sub read_text {
    my ($full, $rel) = @_;
    die "$rel doesn't exist.\n" unless -f $full;
    open my $fh, '<:raw', $full or die "Can't read $rel: $!\n";
    local $/;
    my $bytes = <$fh> // '';
    close $fh;
    die "$rel is a binary file (" . length($bytes) . " bytes), so I won't show it.\n"
        if index(substr($bytes, 0, 8000), "\0") >= 0;
    return decode('UTF-8', $bytes);
}

sub write_text {
    my ($full, $text) = @_;
    open my $fh, '>:raw', $full or die "Can't write that file: $!\n";
    print $fh encode('UTF-8', $text);
    close $fh;
}

sub search_code {
    my ($job, $in) = @_;
    my $pattern = $in->{pattern} // '';
    die "pattern is required.\n" unless length $pattern;
    # --untracked so it also finds files the agent created this job
    my @cmd = ('git', '-C', $job->{wt}, 'grep', '--untracked', '-n', '-I', '-E', '--no-color', '-e', $pattern);
    if (length($in->{path} // '')) {
        my (undef, $rel) = safe_path($job, $in->{path});
        push @cmd, '--', $rel;
    }
    my ($code, $out) = run_cmd({}, @cmd);
    return 'No matches.' if $code == 1;
    die "git grep failed: $out\n" if $code;
    my @hits = map { length > 300 ? substr($_, 0, 300) . '…' : $_ } split /\n/, $out;
    my $more = @hits > 200 ? "\n…and " . (@hits - 200) . ' more. Narrow the pattern or path.' : '';
    return join("\n", @hits[ 0 .. ($#hits < 199 ? $#hits : 199) ]) . $more;
}

# Check one app, or every app with changes in it.
sub run_checks {
    my ($job, $app) = @_;
    my @apps = length($app // '') ? ($app) : changed_apps($job);
    return { ok => 1, report => 'No app folders have changes, so there was nothing to check.' } unless @apps;
    my $ok = 1;
    my @report;
    for my $name (@apps) {
        my $r = check_app($job, $name);
        $ok &&= $r->{ok};
        push @report, "=== apps/$name: " . ($r->{ok} ? 'passed' : 'FAILED') . " ===\n$r->{report}";
    }
    return { ok => $ok, report => join "\n\n", @report };
}

sub changed_apps {
    my ($job) = @_;
    my (undef, $out) = run_cmd({}, 'git', '-C', $job->{wt}, 'status', '--porcelain');
    my %apps;
    for my $line (split /\n/, $out) {
        my $path = substr($line, 3);
        $path =~ s/^.* -> //;      # renames
        $path =~ s/^"(.*)"$/$1/;   # git quotes odd file names
        $apps{$1} = 1 if $path =~ m{^apps/([^/]+)/};
    }
    return grep { -d "$job->{wt}/apps/$_" } sort keys %apps;
}

# CRIME #17: we guess how to check an app by sniffing for files, instead of
# each app declaring its own checks.
# CRIME #5: every job installs dependencies from scratch: npm ci, pip, all of it.
sub check_app {
    my ($job, $app) = @_;
    die "app must be a folder name under apps/, like \"web\".\n" unless $app =~ /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
    my $dir = "$job->{wt}/apps/$app";
    unless (-d $dir) {
        die "apps/$app doesn't exist.\n" if -d "$job->{wt}/apps/web";
        die "apps/$app doesn't exist, and neither does apps/web. Is BASE_BRANCH ($CFG{BASE_BRANCH}) on the monorepo layout yet?\n";
    }

    # Each step: [label, setup or check, timeout in seconds, command...]
    my (@steps, $deps_sig);
    if (-f "$dir/package.json") {
        my $pkg = eval { $JSON->decode(read_bytes("$dir/package.json")) }
            or return { ok => 0, report => "package.json isn't valid JSON: $@" };
        $deps_sig = sha1_hex(read_bytes("$dir/package.json"));
        if (($job->{installed}{$app} // '') ne $deps_sig) {
            # npm ci is faster and exact, but only works if the lockfile matches package.json.
            (undef, my $touched) = run_cmd({}, 'git', '-C', $job->{wt}, 'status', '--porcelain', '--', "apps/$app/package.json");
            my @how = (-f "$dir/package-lock.json" && $touched !~ /\S/) ? ('ci') : ('install');
            push @steps, [ "npm @how", 'setup', 900, 'npm', @how, '--no-audit', '--no-fund' ];
        }
        for my $s (qw(lint typecheck test build)) {
            push @steps, [ "npm run $s", 'check', 600, 'npm', 'run', $s ] if exists(($pkg->{scripts} // {})->{$s});
        }
        push @steps, [ 'no lint, typecheck, test or build scripts in package.json', 'note' ] unless grep { $_->[1] eq 'check' } @steps;
    }
    elsif (-f "$dir/requirements.txt" || -f "$dir/pyproject.toml") {
        my $py = "$dir/.venv/bin/python";
        my @files = grep { -f "$dir/$_" } qw(requirements.txt requirements-dev.txt pyproject.toml);
        $deps_sig = sha1_hex(join "\0", map { read_bytes("$dir/$_") } @files);
        if (($job->{installed}{$app} // '') ne $deps_sig) {
            push @steps, [ 'create .venv', 'setup', 300, $CFG{PYTHON}, '-m', 'venv', '.venv' ] unless -x $py;
            for my $req (grep { /^requirements/ } @files) {
                push @steps, [ "pip install -r $req", 'setup', 900, $py, '-m', 'pip', 'install', '-q', '-r', $req ];
            }
            push @steps, [ 'pip install -e .', 'setup', 900, $py, '-m', 'pip', 'install', '-q', '-e', '.' ]
                if -f "$dir/pyproject.toml" && !-f "$dir/requirements.txt";
        }
        push @steps, [ 'compile check', 'check', 300, $py, '-m', 'compileall', '-q', '-x', '(^|/)\.venv/', '.' ];
        push @steps, has_python_tests($dir)
            ? [ 'pytest', 'check', 900, $py, '-m', 'pytest', '-q' ]
            : [ 'no tests found (test_*.py)', 'note' ];
    }
    elsif (my @pl = do { opendir(my $dh, $dir); sort grep { /\.pl$/ && -f "$dir/$_" } readdir $dh }) {
        push @steps, [ "perl -c $_", 'check', 60, 'perl', '-c', $_ ] for @pl;
    }
    else {
        return { ok => 1, report => "Skipped: no package.json, requirements.txt, pyproject.toml or .pl files, so I don't know how to check it." };
    }

    my ($ok, $setup_ok, @report) = (1, 1);
    for my $step (@steps) {
        my ($label, $kind, $timeout, @cmd) = @$step;
        if ($kind eq 'note') { push @report, "note: $label"; next }
        my ($code, $out) = run_cmd({ cwd => $dir, timeout => $timeout, scrub => 1 }, @cmd);
        my $passed = $code == 0 || ($label eq 'pytest' && $code == 5);    # 5 = no tests collected
        push @report, "$label: " . ($passed ? 'passed' : "FAILED (exit $code)") . "\n" . tail($out, $passed ? 500 : 4000);
        next if $passed;
        $ok = 0;
        if ($kind eq 'setup') { $setup_ok = 0; last }    # nothing else can work without dependencies
    }
    $job->{installed}{$app} = $deps_sig if $setup_ok && $deps_sig;
    return { ok => $ok, report => join "\n\n", @report };
}

sub has_python_tests {
    my ($dir) = @_;
    my $found = 0;
    find({
        no_chdir => 1,
        wanted   => sub {
            if (-d $_ && m{/(\.venv|node_modules|__pycache__|\.git)$}) { $File::Find::prune = 1; return }
            $found = 1 if m{/(test_[^/]*|[^/]*_test)\.py$};
        },
    }, $dir);
    return $found;
}

sub read_bytes {
    my ($file) = @_;
    open my $fh, '<:raw', $file or die "Can't read $file: $!\n";
    local $/;
    my $bytes = <$fh> // '';
    close $fh;
    return $bytes;
}

sub git_diff {
    my ($job) = @_;
    run_cmd({}, 'git', '-C', $job->{wt}, 'add', '--intent-to-add', '--', '.', @JUNK_PATHSPECS);    # so new files show up
    my ($code, $out) = run_cmd({}, 'git', '-C', $job->{wt}, 'diff', '--stat', '--patch');
    die "git diff failed: $out\n" if $code;
    return 'No changes yet.' unless $out =~ /\S/;
    return length $out > 30000 ? substr($out, 0, 30000) . "\n…(diff cut off)" : $out;
}

sub tail {
    my ($s, $n) = @_;
    return length $s > $n ? '…' . substr($s, -$n) : $s;
}

# Run a command without a shell. Returns (exit code, stdout+stderr).
sub run_cmd {
    my ($opt, @cmd) = @_;
    my $pid = open(my $fh, '-|') // die "fork failed: $!\n";
    if ($pid == 0) {
        open STDERR, '>&', \*STDOUT;
        open STDIN, '<', '/dev/null';
        if ($opt->{cwd}) { chdir $opt->{cwd} or POSIX::_exit(126) }
        if ($opt->{scrub}) {
            delete @ENV{ @SECRET_VARS, qw(GH_TOKEN GITHUB_TOKEN) };
            $ENV{CI} = 1;                               # test runners: run once, don't watch
            $ENV{PIP_DISABLE_PIP_VERSION_CHECK} = 1;
        }
        $ENV{GIT_TERMINAL_PROMPT} = 0;
        alarm($opt->{timeout} // 300);    # survives exec, kills the command if it hangs
        exec { $cmd[0] } @cmd or POSIX::_exit(127);
    }
    local $/;
    my $out = <$fh> // '';
    close $fh;
    my $code = $? == -1 ? 127 : ($? & 127) ? 128 + ($? & 127) : $? >> 8;
    return ($code, decode('UTF-8', $out));
}

1;
