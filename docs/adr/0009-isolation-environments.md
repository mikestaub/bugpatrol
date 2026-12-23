# ADR 0009 — Isolation environments

**Status** Proposed

## Context

A desktop setup step may need the same display, session bus and files as the
application. Starting the private display when the driver connects leaves setup
outside the session. Removing it when the driver closes prevents teardown from
using it.

## Decision

The desktop environment owns provisioning, commands, artifact copies, the
post-setup hook, transport creation and disposal. It also supplies the platform
description and prerequisite checks. Xvfb is the default. Electron continues to
use its own display launcher.

Explore, patrol, replay and fix retests use one app session. It provisions the
environment before setup, passes setup captures to the environment, then
connects the driver. Cleanup closes the driver, runs teardown and disposes of
the environment, including after partial startup. Review can relaunch a driver
during a comparison and supports only the default environment.

Host steps inherit ordinary setup variables by default. Each step must opt in
to Bugpatrol credentials by name. Guest commands receive only explicit additions
to the guest environment. Guest connection fields resolve declared names only.

## Consequences

Xvfb isolates the display and profile while sharing the filesystem. Repository
commands still require a trusted checkout. Invalid configuration is a usage
error. Missing desktop prerequisites mean Bugpatrol could not test the app.

## Exploration and delivery

Each patrol attempt has its own record in the profile's `runs/nights/`
directory. Retries can share a logical night while keeping distinct attempt
and session IDs. Each planned exploration starts quarantined. A successful
observation counts as tested once the session ends without a fatal failure.
A failure after an observation is partial. An attempt with no observation is
not tested, except for a confirmed startup crash.

The driver reports transport and capture failures independently of model
output. A missing window needs a fresh crash report for this app to count
as product evidence. The judge, dashboard and publisher read the redacted
diagnostic excerpt inline. They never need to open a guest file or invent a
screenshot. An unexplained window loss quarantines the session.

Only eligible explorations contribute candidates, baselines, sightings,
absence counters and automatic issue closures. Pending effects stay local
until teardown succeeds, even with judging disabled. The run records GitHub
delivery separately so an undelivered finding remains visible even when
testing succeeded. A one-off patrol with no testing, incomplete testing or
delivery problems exits with infrastructure code 4.
