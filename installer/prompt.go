package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/term"
)

var errAborted = errors.New("stopped; nothing further was changed")

// ui asks questions. Without a terminal every question must already be answered by a flag or an
// environment variable.
type ui struct {
	in          *bufio.Reader
	out         io.Writer
	interactive bool
	yes         bool
	secret      func() (string, error)
}

func newUI(yes bool) *ui {
	fd := int(os.Stdin.Fd())
	return &ui{
		in: bufio.NewReader(os.Stdin), out: os.Stdout, interactive: term.IsTerminal(fd), yes: yes,
		secret: func() (string, error) { b, err := term.ReadPassword(fd); return string(b), err },
	}
}

func (u *ui) say(format string, a ...any) { fmt.Fprintf(u.out, format+"\n", a...) }

func (u *ui) line() (string, error) {
	s, err := u.in.ReadString('\n')
	if err != nil && s == "" {
		return "", errAborted
	}
	return strings.TrimSpace(s), nil
}

// ask returns preset if set, else asks until check passes. An empty answer takes def.
func (u *ui) ask(question, preset, def, flag string, check func(string) error) (string, error) {
	if preset != "" || !u.interactive {
		v := preset
		if v == "" {
			v = def
		}
		if err := check(v); err != nil {
			return "", fmt.Errorf("%s: %w", flag, err)
		}
		return v, nil
	}
	for {
		if def != "" {
			fmt.Fprintf(u.out, "%s [%s]: ", question, def)
		} else {
			fmt.Fprintf(u.out, "%s: ", question)
		}
		v, err := u.line()
		if err != nil {
			return "", err
		}
		if v == "" {
			v = def
		}
		if err := check(v); err != nil {
			u.say("  %v", err)
			continue
		}
		return v, nil
	}
}

// askSecret reads a hidden value, or takes it from the environment. It is never echoed.
func (u *ui) askSecret(question, env string, required bool) (string, error) {
	if v := strings.TrimSpace(os.Getenv(env)); v != "" {
		u.say("%s: taken from %s", question, env)
		return v, nil
	}
	if !u.interactive {
		if required {
			return "", fmt.Errorf("set %s", env)
		}
		return "", nil
	}
	for {
		fmt.Fprintf(u.out, "%s (hidden): ", question)
		v, err := u.secret()
		fmt.Fprintln(u.out)
		if err != nil {
			return "", err
		}
		if v = strings.TrimSpace(v); v != "" || !required {
			return v, nil
		}
	}
}

func (u *ui) confirm(question string) error {
	if u.yes {
		return nil
	}
	if !u.interactive {
		return errors.New("no terminal to confirm on; pass -yes together with -context")
	}
	fmt.Fprintf(u.out, "%s [y/N]: ", question)
	v, err := u.line()
	if err != nil {
		return err
	}
	if v = strings.ToLower(v); v != "y" && v != "yes" {
		return errAborted
	}
	return nil
}
